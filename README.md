<!-- readme:header:start -->
[![Plumb: Measure plans and price construction bids.](docs/readme/plumb.webp)](docs/readme/plumb.webp)
<!-- readme:header:end -->

# Plumb

Measure a construction drawing, price the work and trace each quantity back to the marks behind it. Plumb is a native desktop app for **macOS, Windows and Linux**. Projects stay on your computer. No account or model key required.

[Product tour](https://plumb.hudger.com/takeoff) · [Get started](#get-started) · [Build a bundle](docs/packaging.md) · [Assistant](docs/guide.md) · [MCP server](docs/agents.md) · [MIT license](LICENSE)

![Plumb open on the Juniper House ground floor. Color-coded rooms, cabinet lengths and door counts sit alongside their quantities.](docs/readme/takeoff.png)

## Try Juniper House

The sample opens with three drawings, six interior doors and an **$18,670.59** base bid. Try these checks before importing your own plans.

1. **Find the flooring.** Open **Summary** and select **Trace** next to Dining under White oak. That room contributes 129.92 ft² to a 480.8 ft² floor. At 8% waste the order grows to 519.26 ft², but labor stays tied to the installed area.
2. **Add a door.** On A101 choose **Interior doors**, select **Count** and click once on the drawing. The seventh door adds $295 in materials and $120 in labor. With markup and tax the estimate becomes **$19,158.63**. Use **Undo** to go back.
3. **Compare plans.** Open **More → Align revision** and choose A102. Check the kitchen extension in blue. Cycle the revision view to isolate each sheet.

**Keep a detail open.** Choose **File → New review window** and switch to A501. Open another review window for A102. You can pan and zoom each drawing independently while you work on A101. Both review windows are read-only. They follow the saved revision and active bid, so pending measurements stay in the editor until approved.

![Three native windows on Linux: the ground floor in the editor, the revision above and the section below.](docs/readme/three-windows.png)

**Save the view, not a screenshot.** Zoom in on the kitchen. In **More → Saved views and history**, name the view and save it. You can reopen it after restarting Plumb. Select a detail link and choose **Edit → Follow link** to visit the target sheet. **Back** returns to the previous sheet at the same zoom and position.

**Link the drawings.** On a searchable PDF, open **Search → Find detail links on this sheet**. Plumb checks printed callouts such as `2/A501` against sheet names beginning with a unique number like `A501`. Choose **Locate**, check the callout, then **Add link**. Nothing opens outside the project.

**Separate trades.** Open **More → Layers** to hide Floor finishes while checking the millwork. Hidden conditions still count toward the bid. Use **Duplicate** to start a new condition with the same style and rates, then adjust it before saving.

[Check the sample dimensions](docs/sample.md) · [Try the flooring calculator](https://plumb.hudger.com/estimating)

![The estimate after counting the seventh door. Each priced line shows its quantity, waste, material, labor and subcontract cost.](docs/readme/estimate.png)

<details>
<summary><strong>Trace a price back to the plan</strong></summary>

![White oak broken down by room in Summary, with a Trace button for each measurement.](docs/readme/summary.png)

</details>

<details>
<summary><strong>Compare the revised kitchen</strong></summary>

![The A102 extension appears in blue over the original marked floor plan.](docs/readme/overlay.png)

</details>

## Measure and price the work

| Task | Tools |
| --- | --- |
| Prepare sheets | Import PDFs, PNGs, JPEGs and TIFFs. Choose **File → Import selected pages** for a range like `1, 3-5, 8`. Replace a plan, straighten a scan, adjust contrast, find text and calibrate against a known distance. |
| Measure | Trace lengths and three-point arcs, outline areas, cut holes, draw circles and count fixtures. Review repeated symbols before adding them. |
| Organize | Assign locations, split quantities across phase zones and repeat a group on a differently scaled sheet. Shift-click or box-select marks to move, mirror, resize or rotate together. |
| Review | Check missing rates and unverified scales. Compare drawing revisions and restore a saved project revision without erasing later work. |
| Price | Separate base work, alternates and change orders. Track measured and order quantities, labor, materials and subcontracts. Review the accepted scope before handoff. |
| Deliver | Export a marked drawing as PDF or PNG. Send an itemized estimate as a PDF, editable workbook or CSV. Save the whole project or current sheet as a `.plumb` package. |

**Try a tile layout.** Select the kitchen area, open the selection’s **Edit** menu and choose **tiles**. A one-foot grid on this 169.36 ft² floor gives **154 whole tiles and 26 cuts** before reuse. Shift the grid to compare cuts at the edges.

![One-foot tile grid over the kitchen. Green cells are whole tiles; orange edge pieces need cuts.](docs/readme/tiles.png)

**More worked drawings:** [Landscaping](https://plumb.hudger.com/landscaping) · [Electrical](https://plumb.hudger.com/electrical) · [Fencing](https://plumb.hudger.com/fencing) · [Flooring](https://plumb.hudger.com/flooring)

Open **View measured geometry** on a trade page for the revised drawing, editable project, PDF and spreadsheet. In Plumb, choose **File → Open project → Restore a project package** to open the `.plumb` file as a separate job.

### Price a repeating floor plan

1. Select the kitchen tile and Shift-click the cabinet run. Choose **Edit → Repeat group**. Pick **Linked repeat** to keep both measurements tied to the original, or **Independent copy** for a one-off layout.
2. Enter `East / Level 2 / Kitchen`, choose a calibrated destination sheet and click the top-left corner of the new group. Plumb adjusts for the difference in scale. Each placement is priced once, before sheet and mark repetitions.
3. Select a linked measurement and choose **Edit → Go to source**. Changing the original updates every linked copy. **Detach group** keeps the current geometry and price, but stops future updates. Detach before deleting or splitting the source.
4. Under **File → Bid areas**, open **East → Level 2**. Select **Show this area and subareas** to see the floor total. To assign existing measurements, select them and choose **Edit → Assign to bid area**.

![The East wing estimate includes only second-floor tile and cabinets. Both reflect the latest quantities from the linked kitchen.](docs/readme/rollup.png)

## Get started

Install Git, [Blood 0.0.26](https://github.com/anomalyco/blood/releases/tag/v0.0.26), Clang, `wasm-ld` and [Bun 1.4.2](https://bun.sh/). Build on the target OS. The [desktop workflow](.github/workflows/native-desktop.yml) includes the exact toolchain setup and checksums.

- **macOS:** install the Xcode command line tools and LLVM with the WebAssembly linker.
- **Windows:** use an x64 developer shell with Visual Studio C++ build tools, the Windows SDK and LLVM. The workflow also shows how to build the portable engine on Linux.
- **Linux:** install Wayland, XKB, XCB/RandR, FreeType, HarfBuzz and Fontconfig development packages, `pkg-config`, a working Vulkan driver and [wgpu-native 29.0.1.1](docs/packaging.md#linux-wgpu-library). Install Zenity or KDialog for file pickers and confirmations.

```sh
git clone https://github.com/Hudger/plumb.git
cd plumb
blood pkg fetch
bun install --frozen-lockfile
bun run build
bun run start
```

Open **File → New project** for a blank job. Choose feet or meters before importing drawings. In Takeoff, press **S** to calibrate, **L** for length, **A** for area or **C** for count. Press **Enter** to finish a shape or **Esc** to return to selection. Edits save locally.

Keep the original files. Plumb packages contain rendered sheets and searchable text, not the original files or revision history. Verify scale against a known dimension on each sheet before relying on a bid. A marked PDF is a visual handoff, not a calibration reference.

## Ask about the quantities

Open **Assistant → Providers** (the sliders icon) to use a ChatGPT sign-in through Codex, a local model or an OpenAI- or Anthropic-compatible endpoint. Browse the models.dev catalog or enter an endpoint yourself. **Add context** lets you review quantities before sharing them. Expand the line above a reply to see which model answered and what you shared for that turn.

![A question about the white oak order in the native conversation sidebar. The drawing stays visible beside the answer.](docs/readme/conversation.png)

<details>
<summary><strong>Check what went to the model</strong></summary>

![The expanded reply in dark mode shows that Plumb sent quantities from revision 7 and two earlier messages, but no drawing.](docs/readme/activity-dark.png)

</details>

**Plan a takeoff → Full takeoff** works through a set of verified drawings. Try “Measure the paving net of planting beds, trace the edging and count the trees.” A vision model measures and checks each sheet. Plumb calculates the quantities and price locally. Open every sheet to review the marks, exclude mistakes and check missing rates before saving one revision.

![A two-sheet landscape takeoff in review. Check the terrace cutout, stepped edging and individual trees before saving.](docs/readme/full-takeoff.png)

For one quick **Single pass**, send coordinates or choose **Attach drawing for this turn**. Plumb asks before sending entire base sheets, including title blocks. Nothing is added until you approve. The screenshots use a local test endpoint and fictional projects. [Try the two-sheet example](docs/guide.md#try-the-two-sheet-example) with or without a model account.

**Prefer to stay offline?** On a calibrated plan, choose **More → Trace enclosed rooms** and select an area condition. Plumb looks for closed outlines on the original sheet without sending anything. Inspect the results for open doorways, furniture and interior voids.

![Two rooms found on an unmarked plan. Select a numbered measurement to zoom in or exclude it from the draft.](docs/readme/rooms.png)

<details>
<summary><strong>Review a proposed door before saving</strong></summary>

![An unsaved door proposal with the before and after prices, Apply proposal and Discard.](docs/readme/proposal.png)

</details>

[Assistant setup](docs/guide.md) covers credential handling, the Tinker adapter and optional System One classification. For external agents, use the [local MCP server](docs/agents.md) and the [takeoff](skills/plumb-takeoff/SKILL.md) and [audit](skills/plumb-audit/SKILL.md) skills. Give each agent a one-hour, revocable grant for one project. Start read-only. Editing grants support previews and revision-checked writes, not bid approval.

## Hand off an estimate

Select the bid option you want to send. Open **Export** and choose **All sheets** or **Current sheet**. Enter a bid area to include its subareas, or a full room path to send just that room. For example, `Dining` on Juniper House gives a **$1,587.44** estimate for white oak without listing rates for other rooms. The location filter applies to the estimate PDF, workbook and CSV, not to drawing or project packages.

Use the itemized PDF for a printable estimate. To try different rates and allowances, open the `.xml` workbook in a spreadsheet editor that supports Excel 2003 XML. Formulas recalculate without changing the bid saved in Plumb. Spreadsheet readers have limited numeric precision, so check unusually large estimates against the PDF. Export again after revising the drawing.

**Try it:** export the original Juniper House bid. Change the shaded white oak material rate from $6.75 to $7.75. The new total should be **$19,281.24**, including 12% markup and 5% tax. Labor stays the same.

## Work with another estimator

Open **File → Shared drive** and publish to a dedicated folder on a trusted drive. A teammate can join that folder to make a local copy. Both of you can work offline. Sync to publish edits or bring in changes. If both copies changed, open the shared revision separately for comparison. Plumb does not merge simultaneous edits.

Use a filesystem with immediate updates and atomic hard links, not a delayed cloud mirror. The drive controls access to the full job, including drawings, notes and rates. Each snapshot is limited to 128 MiB. Local grants and revision history stay on your computer. Keep backups and never share the live SQLite file.

To reuse prices, choose **File → New project with these rates**. It carries over units, conditions, markup and tax. Client details, notes, sheets, measurements and bids stay behind.

## Development

Blood draws the native window and owns the geometry, pricing, reports and MCP protocol. The desktop uses the Loom Draft design profile. A private pipe connects the editor to a Bun helper for SQLite, file decoding, raster output and optional provider connections. Blood Web renders the separate public website.

```sh
blood check
blood lint
blood test --engine native
bun run build --release
bun test tests
bun run test:desktop
bun run package
```

Desktop tests use disposable profiles. See [packaging](docs/packaging.md) for the unsigned host bundles, [AGENTS.md](AGENTS.md) for source boundaries and [DESIGN.md](DESIGN.md) for interface conventions.

## License

[MIT](LICENSE). Packaged builds include notices for bundled dependencies.
