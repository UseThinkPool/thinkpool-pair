function legacyQuestionAnswers (decision, questions) {
  if (typeof decision !== 'string' || !decision.startsWith('answer:')) return {}
  const text = decision.slice(7).trim()
  if (!text || !questions.length) return {}
  if (questions.length === 1) {
    const question = questions[0]
    const prefix = `${question.header || 'Q1'}: `
    const value = text.startsWith(prefix) ? text.slice(prefix.length) : text
    return { [String(question.id || 0)]: { answers: [value] } }
  }
  const answers = {}
  questions.forEach((question, index) => {
    const id = String(question.id || index)
    const marker = `${index ? '; ' : ''}${question.header || `Q${index + 1}`}: `
    const start = text.indexOf(marker)
    if (start < 0) return
    const valueStart = start + marker.length
    const nextQuestion = questions[index + 1]
    const nextMarker = nextQuestion ? `; ${nextQuestion.header || `Q${index + 2}`}: ` : null
    const end = nextMarker ? text.indexOf(nextMarker, valueStart) : -1
    const value = text.slice(valueStart, end < 0 ? undefined : end).trim()
    if (value) answers[id] = { answers: [value] }
  })
  return answers
}

// Codex and Hermes use different native tool protocols, but the room answer is
// one contract. Keep filtering, multi-select preservation, and legacy fallback
// in one pure adapter so the two runtimes cannot drift independently.
export function questionAnswerResponse (result, questions = []) {
  const supplied = result && typeof result === 'object' ? result.answers : null
  const answers = {}
  if (supplied && typeof supplied === 'object') {
    const allowed = new Set(questions.map((question, index) => String(question?.id || index)))
    for (const [id, value] of Object.entries(supplied)) {
      if (!allowed.has(String(id)) || !Array.isArray(value?.answers)) continue
      const values = value.answers.map((answer) => String(answer)).filter(Boolean)
      if (values.length) answers[String(id)] = { answers: values }
    }
  }
  const responder = result?.responder && typeof result.responder === 'object'
    ? {
        id: typeof result.responder.id === 'string' ? result.responder.id : null,
        name: typeof result.responder.name === 'string' ? result.responder.name : null,
      }
    : null
  if (Object.keys(answers).length) return { answers, ...(responder ? { responder } : {}) }
  const decision = result && typeof result === 'object' ? result.decision : result
  return { answers: legacyQuestionAnswers(decision, questions), ...(responder ? { responder } : {}) }
}

export function hermesUserInputResponse (result, questions = []) {
  const decision = result && typeof result === 'object' ? result.decision : result
  return {
    status: String(decision || '').startsWith('answer:') ? 'answered' : decision === 'timeout' ? 'timed_out' : 'dismissed',
    ...questionAnswerResponse(result, questions),
  }
}
