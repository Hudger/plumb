# Assistant and scope review

## Ask about a takeoff

Open **Assistant** and choose **Providers** (the sliders in the header).
Choose a provider and search its models, or
select **Add custom endpoint**. Plumb looks up names, logos, supported models
and published prices on [models.dev](https://models.dev/). Verify the
endpoint, model and actual billing with your provider.

- **ChatGPT:** install the official Codex CLI and choose **Use existing ChatGPT
  sign-in** or sign in through the browser. Select an available model.
  Plumb talks to the Codex app server, not the ChatGPT app's credential store.
  Codex owns authentication. Disconnecting in Plumb leaves Codex signed in.
  If needed, set `PLUMB_CODEX` to the absolute executable path (`codex.exe`
  on Windows).
- **Custom:** enter the complete URL, model ID and optional API key.
  Supported protocols are OpenAI Responses (`/v1/responses`), Chat Completions
  (`/v1/chat/completions`) and Anthropic Messages (`/v1/messages`). Remote
  endpoints require HTTPS. HTTP is allowed on loopback for local inference.
  Profiles are saved locally. API keys stay in memory for the session only.

Conversations are local to a project. Each turn sends the current question and
up to five recent question-and-answer pairs, with a combined 24,000-byte budget
including context. Start a new conversation to change providers. A model may
retain what you send according to its own terms.

**Add context** starts off. Enable it to ask, for example, “Which
rooms make up the white oak order?” Review the exact context before sending.
Ordinary questions share structured quantities only. Attached context isn't
saved as a message, but answers can repeat it.

Press **Enter** or the up arrow to send. **Stop** cancels a pending request.
Use the copy icon under a reply to copy its text. The clock arrow in the
header opens **History**. The pencil starts a new conversation.
When you disconnect a profile, its conversations stay in History for reading
and copying. Start a new conversation to use another model.

Expand the line above a reply to check what Plumb shared for that turn.
It shows the model, how many earlier messages went with the question, and
the project revision when you shared quantities, coordinates or a drawing.
These details stay with the local conversation. Plumb leaves prior replies
without recorded details unchanged and never forwards those records to a model.

## Trace a drawing

Verify the scale against a known dimension and create the area, length or
count conditions you want to use. Choose one of these routes:

- **More → Trace enclosed rooms** finds closed regions in the original sheet
  on your device. Choose an area condition. Thin lines, open doors, hatching,
  title blocks and enclosed objects can lead to missed or spurious regions.
  Check islands, shafts and other deductions manually.
- **Assistant → Plan a takeoff** shares coordinates, visible editable
  conditions and existing measurements, but no image by default.
- **Attach drawing for this turn** replaces the list of existing marks
  with a reduced PNG of the entire base sheet. This is not a crop of the
  viewport. The image includes all printed information, even text outside
  the current view. Plumb excludes its own overlays, hidden revisions, PDF
  metadata and separate text layer. Review the destination, sheet, revision
  and context before consenting. Choose a vision-capable model through
  Codex or a direct endpoint. A configured text adapter cannot forward images.

For example, ask “Outline each paved court, then count each drain symbol.”
Plumb checks point bounds, condition types, exact duplicates and the geometry
of every proposed mark. It computes quantities and costs locally. The model
cannot set a price or approve an edit. Zoom into the preview and check for
missed features, offset corners, duplicate marks and overlapping work. Exclude
individual items to recalculate the preview. **Discard** drops all draft
marks. **Apply proposal** asks for confirmation and checks the saved revision
again before writing. Undo restores the previous measurement set.

Attachment permission resets after one request. Plumb does not store the
image in conversation history. The provider's retention policy still applies.
MCP grants do not confer access to drawing pixels or authority to send them.

## Use a Tinker adapter

For compatible API profiles, `PLUMB_CHAT` can point to a trusted, executable
Tinker adapter instead of the built-in transport. Use an absolute path to a
regular file, not a symlink. It receives `TINKER_PROTOCOL`, `TINKER_URL`,
`TINKER_MODEL` and `TINKER_API_KEY` as environment variables. The adapter
gets one JSON request on stdin and returns one JSON response on stdout:

```json
{"messages":[{"role":"user","text":"How much flooring should I order?"}],"context":"Area: 40 ft². Waste: 10%."}
```
```json
{"ok":true,"text":"Order 44 square feet.","inputTokens":27,"outputTokens":6}
```

This separate process has access to the endpoint key and request. Do not log
either. ChatGPT connections always go through Codex.

## Connect a System One classifier and scope reviewer

Plumb works offline without a model. For assistance, set `PLUMB_GUIDE` to the
absolute path of a trusted executable before starting the app. It must be a
regular file, not a symbolic link. The executable is not included in desktop
bundles. The interface below allows any implementation that follows the same
contract, including one connected to a local model.

**New condition → Suggest measurement** sends the name only. **Review → Run
scope review** lets you choose project notes or a condition name and type,
up to 2,000 UTF-8 bytes per request. Each request requires separate consent.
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
