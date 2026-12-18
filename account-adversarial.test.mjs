import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createClient } from '@supabase/supabase-js'
import { refreshAccountSession, scheduleTokenRefresh } from './account.mjs'

const jwt = exp => ['eyJhbGciOiJIUzI1NiJ9',Buffer.from(JSON.stringify({exp,sub:'synthetic-person'})).toString('base64url'),'c2ln'].join('.')
const session = rt => ({refresh_token:rt,access_token:jwt(Math.floor(Date.now()/1000)+3600),expires_at:Math.floor(Date.now()/1000)+3600,user:{id:'synthetic-person'}})
// Import the real store with test-only OS/filesystem adapters. This works
// against readable and minified artifacts without changing HOME or real tokens.
async function isolatedStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-adversarial-auth-'))
  const fault = path.join(dir, 'fail-write')
  const moduleUrl = source => `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`
  const osUrl = moduleUrl(`export default {homedir:()=>${JSON.stringify(dir)}}`)
  const fsUrl = moduleUrl(`import fs from 'node:fs'; export default {...fs, renameSync(...args) {
    if (fs.existsSync(${JSON.stringify(fault)})) throw Object.assign(new Error('synthetic disk full'), {code:'ENOSPC'});
    return fs.renameSync(...args);
  }}`)
  const source = fs.readFileSync(new URL('./auth-store.mjs', import.meta.url), 'utf8')
    .replace(/(['"])node:os\1/g, JSON.stringify(osUrl))
    .replace(/(['"])node:fs\1/g, JSON.stringify(fsUrl))
  const store = await import(moduleUrl(source))
  return {...store, fail:()=>fs.writeFileSync(fault,''), recover:()=>fs.rmSync(fault), clean:()=>fs.rmSync(dir,{recursive:true,force:true})}
}

test('failed credential writes retain the rotated session and retry persistence before another rotation',async()=>{
  const store=await isolatedStore()
  try {
    store.saveAuth(session('synthetic-old'))
    store.fail()
    let requests=0
    const sb={auth:{refreshSession:async()=>{requests++;return {data:{session:session('synthetic-new')}}}}}
    const deps={load:store.loadAuth,save:store.saveAuth,acquire:()=>true,release(){}}
    const first=await refreshAccountSession(sb,'synthetic-old',deps)
    assert.equal(first.session.refresh_token,'synthetic-new')
    assert.equal(first.persistenceError.code,'ENOSPC')
    assert.equal(store.loadAuth().refresh_token,'synthetic-old')
    store.recover()
    const second=await refreshAccountSession(sb,first.session.refresh_token,deps)
    assert.equal(second.session.refresh_token,'synthetic-new')
    assert.equal(second.persistenceError,undefined)
    assert.equal(requests,1)
    assert.equal(store.loadAuth().refresh_token,'synthetic-new')
  } finally {store.clean()}
})

test('suspension across SDK adoption stays locked and persists an implicit rotation',async t=>{
  const now=Date.now()
  t.mock.timers.enable({apis:['Date'],now})
  let disk={...session('synthetic-sibling'),access_token:jwt(Math.floor(now/1000)+40),expires_at:Math.floor(now/1000)+40}
  let fileLocked=false,rotatedWithoutLock=false,requests=0,saves=0
  const sb=createClient('https://synthetic.example.test','anon',{auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false},global:{fetch:async url=>{
    assert.match(String(url),/token\?grant_type=refresh_token/)
    requests++;rotatedWithoutLock=!fileLocked
    return new Response(JSON.stringify({...session('synthetic-rotated'),expires_in:3600,token_type:'bearer'}),{status:200,headers:{'Content-Type':'application/json'}})
  }}})
  await sb.auth.initialize()
  const setSession=sb.auth.setSession.bind(sb.auth)
  sb.auth.setSession=(...args)=>{const pending=setSession(...args);t.mock.timers.tick(60_000);return pending}
  const pending=refreshAccountSession(sb,'synthetic-old-memory',{load:()=>disk,save:s=>{saves++;disk=s},acquire:()=>{fileLocked=true;return true},release:()=>{fileLocked=false}})
  const result=await pending
  assert.equal(requests,1)
  assert.equal(rotatedWithoutLock,false)
  assert.equal(result.adopted,false)
  assert.equal(saves,1)
  assert.equal(disk.refresh_token,'synthetic-rotated')
})

test('a new login during cross-lock release suppresses the old reconnect error',async()=>{
  const store=await isolatedStore()
  try {
    const old=session('synthetic-old')
    store.saveAuth(old)
    const sb={auth:{refreshSession:async()=>({error:{code:'session_not_found'}})}}
    const deps={load:store.loadAuth,save:store.saveAuth,acquire:()=>true,release(){},crossLock:{acquire:async()=>true,release:async()=>{store.saveAuth(session('synthetic-new-login'))}}}
    const timer=scheduleTokenRefresh({sb,session:old,refresh:(client,rt)=>refreshAccountSession(client,rt,deps),onReconnectRequired:error=>store.markAuthReconnectRequired(error.code)})
    try {await timer._tick()} finally {timer.cancel()}
    assert.equal(store.loadAuth().refresh_token,'synthetic-new-login')
    assert.equal(store.loadAuth().reconnect_required,undefined)
  } finally {store.clean()}
})


for (const replacement of [null, session('manual-new-login')]) {
  test(`failed save cannot overwrite a ${replacement ? 'new login' : 'manual disconnect'} on retry`, async () => {
    let disk = session('old'), calls = 0, writes = 0
    const sb = {auth:{
      refreshSession: async () => {calls++;return {data:{session:session('rotated')}}},
      setSession: async () => ({data:{session:replacement}}),
    }}
    const deps = {load:()=>disk,save:()=>{writes++;throw new Error('disk full')},acquire:()=>true,release(){}}
    assert.ok((await refreshAccountSession(sb, 'old', deps)).persistenceError)
    disk = replacement
    const result = await refreshAccountSession(sb, 'rotated', deps)
    assert.equal(result?.session?.refresh_token || null, replacement?.refresh_token || null)
    assert.equal(disk, replacement)
    assert.equal(writes, 1)
    assert.equal(calls, 1)
  })
}

test('disconnect during SDK adoption cannot return the old authenticated session', async () => {
  let disk = session('sibling')
  const sb = {auth:{setSession:async()=>{const held=disk;disk=null;return {data:{session:held}}}}}
  const result = await refreshAccountSession(sb, 'old', {
    load:()=>disk,acquire:()=>true,release(){},save(){assert.fail('disconnect must win')},
  })
  assert.equal(result, null)
})

test('fresh startup adoption waits for serialization instead of touching the SDK without a lock', async () => {
  let sdkCalls = 0
  const sb = {auth:{setSession:async()=>{sdkCalls++},refreshSession:async()=>{sdkCalls++}}}
  const result = await refreshAccountSession(sb, 'saved', {
    preferSaved:true,load:()=>session('saved'),acquire:()=>false,wait:async()=>{},release(){assert.fail('no lock owned')},
  })
  assert.equal(result, null)
  assert.equal(sdkCalls, 0)
})


test('a stale reconnect marker cannot hide a saved login from startup or the launcher', async () => {
  const store = await isolatedStore()
  try {
    store.saveAuth(session('valid-login'))
    store.markAuthReconnectRequired('session_not_found')
    assert.equal(store.hasSavedAccountLogin(store.loadAuth()), true)
    assert.equal(store.hasSavedAccountLogin(null), false)
    store.clearAuth()
    assert.equal(store.hasSavedAccountLogin(store.loadAuth()), false)
  } finally {store.clean()}
})


test('a throwing SDK restore remains retryable and releases both locks', async () => {
  const disk = session('saved')
  const error = new Error('transport failed unexpectedly')
  let releases = 0
  const result = await refreshAccountSession({auth:{setSession:async()=>{throw error}}}, 'old', {
    load:()=>disk,acquire:()=>true,release(){releases++},crossLock:{acquire:async()=>true,release:async()=>{releases++}},
  })
  assert.equal(result.error, error)
  assert.equal(releases, 2)
})

test('bad saved access JWT can recover with its valid refresh token under the lock', async () => {
  let disk = session('saved'), locked = false
  const result = await refreshAccountSession({auth:{
    setSession:async()=>({error:{code:'bad_jwt'}}),
    refreshSession:async()=>{assert.equal(locked,true);return {data:{session:session('fresh')}}},
  }}, 'old', {load:()=>disk,save:s=>{disk=s},acquire:()=>{locked=true;return true},release(){locked=false}})
  assert.equal(result.session.refresh_token, 'fresh')
  assert.equal(disk.refresh_token, 'fresh')
})

test('startup schedules a prompt save retry when its first rotation could not persist', async t => {
  t.mock.timers.enable({apis:['setTimeout']})
  const old = session('old')
  let disk = old, writes = 0, requests = 0
  const sb = {auth:{refreshSession:async()=>{requests++;return {data:{session:session('fresh')}}}}}
  const deps = {load:()=>disk,save:s=>{if(++writes === 1)throw new Error('disk full');disk=s},acquire:()=>true,release(){}}
  const startup = await refreshAccountSession(sb, 'old', deps)
  const timer = scheduleTokenRefresh({sb,session:startup.session,retryMs:1000,refresh:(client,rt)=>refreshAccountSession(client,rt,deps)})
  try {
    t.mock.timers.tick(1000)
    for(let i=0;i<12;i++)await Promise.resolve()
    assert.equal(writes, 2)
    assert.equal(requests, 1)
    assert.equal(disk.refresh_token, 'fresh')
  } finally {timer.cancel()}
})


test('malformed saved access token recovers through the real SDK using the saved refresh token', async () => {
  let disk = {...session('saved'), access_token:'malformed'}, locked = false, requests = 0
  const sb = createClient('https://synthetic.example.test', 'anon', {
    auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false},
    global:{fetch:async url=>{
      assert.match(String(url),/token\?grant_type=refresh_token/)
      assert.equal(locked, true)
      requests++
      return new Response(JSON.stringify({...session('recovered'),expires_in:3600,token_type:'bearer'}),{status:200,headers:{'Content-Type':'application/json'}})
    }},
  })
  const result = await refreshAccountSession(sb, 'old-memory', {
    load:()=>disk,save:s=>{disk=s},acquire:()=>{locked=true;return true},release(){locked=false},
  })
  assert.equal(result.session.refresh_token, 'recovered')
  assert.equal(disk.refresh_token, 'recovered')
  assert.equal(requests, 1)
})


test('adopting the same token with corrected expiry persists metadata and still reports adoption', async () => {
  let disk = session('sibling'), writes = 0
  const adopted = {...disk, expires_at:disk.expires_at+1}
  const sb = {auth:{setSession:async()=>({data:{session:adopted}})}}
  const result = await refreshAccountSession(sb, 'old', {
    load:()=>disk,save:s=>{writes++;disk=s},acquire:()=>true,release(){},
  })
  assert.equal(result.adopted, true)
  assert.equal(writes, 1)
  assert.equal(disk.expires_at, adopted.expires_at)
})
