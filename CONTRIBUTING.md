# Contributing

Thanks for looking at the bridge.

## How changes land

Development happens in thinkpool's private monorepo. This repository is a
mirror that is updated on each release. When you open a pull request here, we
review it, apply the change in the monorepo with credit to you, and it arrives
back here with the next release. Your pull request is then closed with a link
to the release that contains it.

## Before you open a pull request

1. Open an issue first for anything larger than a small fix, so we can agree on
   the approach.
2. Run the suite: `npm ci && node run-tests.mjs`. Every file must pass.
3. Keep changes focused. Add or update a test for any behaviour you change.

## Licence

By contributing, you agree that your contribution is licensed under the
Apache License, Version 2.0, the same licence as this project (see section 5 of
the licence).

## Security issues

Do not file security problems as issues. Email security@thinkpool.io instead;
see SECURITY.md.
