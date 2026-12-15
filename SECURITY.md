# Security Policy

## Supported versions

Only the latest release receives security fixes.

| Version | Supported |
| --- | --- |
| 0.1.0 | Yes |
| < 0.1.0 | No |

## Reporting a vulnerability

Please **do not** open a public issue for security problems. Use
[GitHub private vulnerability reporting](https://github.com/logismikolabs/screencheck/security/advisories/new),
or email logismikolabs@gmail.com if you cannot use GitHub reporting.
You get an acknowledgement, and fixes are coordinated before any
public disclosure.

## Scope notes

`screencheck` captures screenshots with `screencap`, inspects them
locally, and can send screenshots to external Vision LLM providers
using your API keys. Reports are welcome for issues such as API key
leakage through reports, logs, or error messages; credential material
from captures leaking into generated reports; and crashes triggered
by malformed or hostile screenshots and manifests.

Out of scope: vulnerabilities in the vision providers' own services,
in Chromium or Playwright (report those upstream), and prompt-level
manipulation of screenshots you point the tool at.
