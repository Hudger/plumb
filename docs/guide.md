# Optional measurement and scope assistance

Plumb works offline without a model. For assistance, set `PLUMB_GUIDE` to the
absolute path of a trusted executable before starting the app. It must be a
regular file, not a symbolic link. The executable is not included in desktop
bundles. The interface below allows any implementation that follows the same
contract, including one connected to a local model.

**New condition → Suggest measurement** sends the name only. **Review → Run
scope review** lets you choose a section of project notes and condition names
and types, up to 2,000 UTF-8 bytes. Each section requires separate consent.
Plumb shows the exact text and executable path for confirmation
before launching the helper. Canceling is the default. A helper can forward
the text to a provider that charges for use. Do not approve a request
containing sensitive text.

The desktop starts one process per request, without a shell or arguments.
It sends a UTF-8 JSON object to standard input, then closes the stream:

```json
{"task":"classify","text":"Handrail along the west stairs"}
```

Return one JSON object on standard output and exit with code zero:

```json
{"ok":true,"kind":"line","review":"","error":""}
```

- `classify`: `kind` is `line`, `area`, `count` or `attachment`. Return an
  empty string for an ambiguous description. A suggestion selects an editable
  field. Nothing saves until the estimator confirms the form.
- `review`: return a plain-text `review` with a short question and a direct
  quote from `text`. Never supply measurements, costs or approvals. Leave
  `kind` empty. Results are displayed as text and do not mutate the project.
- Failure: `{"ok":false,"kind":"","review":"","error":"unavailable"}`.
  Do not echo inputs, credentials or provider diagnostics into errors.
- Input text is limited to 2,000 UTF-8 bytes. The host limits standard output
  to 32 KiB, review text to 2,048 characters and execution to 20 seconds for
  classification or 35 seconds for review.

Helpers run as the current operating-system user. They are not sandboxed.
Configure only executables you trust. The desktop passes selected environment
variables, including configured provider credentials, to the helper process.
Remove `PLUMB_GUIDE` and restart to disable assistance. The MCP server cannot
start the helper or accept a suggestion on your behalf.
