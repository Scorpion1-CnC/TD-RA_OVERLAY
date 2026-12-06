# Code signing policy

Free code signing provided by [SignPath.io](https://about.signpath.io), certificate by
[SignPath Foundation](https://signpath.org).

## What is signed

The release builds of the four helper programs this project builds itself:
`tdoverlay.exe`, `tdclock.exe`, `tdstream.exe` and `tdnames.exe`. They are compiled from the
source in this repository by GitHub Actions (`.github/workflows/build.yml`), and every signing
request is approved by hand. The bundled `node.exe` is the official Node.js build, already
signed by its publisher, and is not re-signed.

## Team roles

- Committers and reviewers: [Scorpion1-CnC](https://github.com/Scorpion1-CnC)
- Approvers: [Scorpion1-CnC](https://github.com/Scorpion1-CnC)

All team members use multi-factor authentication for GitHub and SignPath. Changes from people
outside the team (pull requests) are reviewed by a team member before they are merged.

## Privacy policy

The only data the program sends over the internet: when a replay is opened, its match number
goes to the IONSCAN ladder site to look up the players' names. This can be turned off on the
control page ("Look up player names online"). This program will not transfer any other
information to other networked systems unless specifically requested by the user or the person
installing or operating it.
