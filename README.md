<!-- readme:header:start -->
[![Plumb: Measure plans and price construction bids.](docs/readme/plumb.webp)](docs/readme/plumb.webp)
<!-- readme:header:end -->

# Plumb

Measure a drawing, price the work and trace any quantity back to the marks that produced it. Plumb is an open-source desktop app for construction estimators. Your projects live on your computer.

[Product tour](https://plumb.hudger.com/) · [Get started](#get-started) · [Build a desktop bundle](docs/packaging.md) · [Connect an agent](docs/agents.md) · [Optional AI](docs/guide.md) · [MIT license](LICENSE)

![Juniper House floor plan in Plumb. Colored rooms show flooring areas, a line measures cabinetry, and circles count doors.](docs/readme/takeoff.png)

## Try a takeoff

Plumb opens **Juniper House**, a fictional three-sheet project with measurements and rates you can edit. No account, server or model key required.

1. **Check a quantity.** Open **Summary**, expand **White oak** and click **Trace** beside Dining. The highlighted room accounts for 129.92 of the 480.8 square feet of oak.
2. **Change the price.** In **Estimate**, edit a material rate or waste allowance. Plumb applies waste to the material order, keeps labor tied to measured work, and shows markup and tax separately.
3. **Compare revisions.** On A101, open **Compare revisions** and choose A102. Switch between sheets or overlay them to see where the kitchen grew.
4. **Hand off the job.** Export a marked plan or estimate as PDF, save the numbers as CSV, or send a `.plumb` package with all or selected sheets. Each package opens as a separate project.

[Check the sample dimensions and coordinates](docs/sample.md)

![The estimate for Juniper House itemizes materials, labor, subcontracts, markup and tax for a total of $18,670.59.](docs/readme/estimate.png)

## From plans to a bid

| Step | Tools |
| --- | --- |
| Prepare | Import all or selected pages, replace a sheet, straighten a scan, adjust contrast and find text across PDF pages. Check scale against a known distance and apply it to sheets of known density. Work in feet or meters. |
| Measure | Trace lines and three-point arcs, draw areas and circles, cut holes, count fixtures, and attach openings to walls. Review repeated symbols before adding counts. |
| Organize | Put work on layers, assign locations, split quantities across phase zones and repeat a group on a sheet with a different scale. Shift-click or box-select marks to move, mirror, resize or rotate them together. |
| Review | Check missing rates and unverified scales. Compare quantities between saved revisions and restore an earlier version without erasing later work. |
| Price | Separate base work, alternates and change orders. Track measured and order quantities, material, labor and subcontract costs, then review the accepted scope. |

<details>
<summary><strong>See a quantity traced to its source</strong></summary>

![White oak expanded in the quantity summary, with dining, living and foyer measurements and a trace button for each mark.](docs/readme/summary.png)

</details>

<details>
<summary><strong>See a red and blue revision overlay</strong></summary>

![The A102 kitchen extension appears in blue on top of the marked A101 plan.](docs/readme/overlay.png)

</details>

## Get started

Install [Blood 0.0.26](https://github.com/anomalyco/blood), Clang, `wasm-ld`, Git and [Node.js 24 or newer](https://nodejs.org/). From a terminal:

```sh
git clone https://github.com/Hudger/plumb.git
cd plumb
blood pkg fetch
npm ci
npm run build
npm start
```

Select **Plumb → New project** for a blank job. Choose units before adding plans. Press **S** to calibrate, **L** for a line, **A** for an area, **C** for a count and **?** for shortcuts. Double-click or press **Enter** to finish a shape. Edits save locally.

For curved runs, circular areas, repeated symbols or groups, open the dashed selection tool beside **Markup**. Symbol matching runs locally and looks for copies at the same size and orientation. Click a match to include or exclude it before adding counts.

Select a flat area, then choose **More actions → Tile layout**. Set the tile size and offset to see whole tiles and cuts before adding waste. For the sample kitchen, a one-foot grid needs 154 whole tiles and 26 cuts before reuse.

![Tile grid with whole pieces and cuts in the Juniper House kitchen.](docs/readme/tiles.png)

## Work with another estimator

Open **Plumb → Shared projects** and publish into a dedicated folder on a trusted drive. A teammate can open that folder to make a local copy. Both of you can work offline. Use **Sync now** to publish edits or bring in changes. If both copies changed, Plumb keeps both and offers a separate copy for review. It does not merge simultaneous edits.

Use a filesystem with immediate updates and atomic hard links, not a delayed cloud mirror. The drive controls who can see and change the entire job. Each shared revision includes drawings, project notes and rates, up to 128 MiB per snapshot. Local access grants and revision history stay on your computer. Keep backups and never share the live SQLite file.

To price another job with the same rates, choose **Plumb → New project with current conditions and rates**. This carries over units, conditions, markup and tax. Client details, notes, sheets, measurements and bids stay behind.

**Openings:** use **Deduct from host** to subtract the opening once. Its own rate pays for separate work such as door installation. For a simple void in a floor area, select the area and cut out a hole.

**Before issuing a bid:** verify each sheet against a known dimension and check the active bid scope. Use the original drawings for dimensional checks. Generated PDFs fit the page, not the original drawing scale. Portable packages include rendered pages and searchable text, not the original source files or revision history. Keep your originals.

## Automation

The [local MCP server](docs/agents.md) shares the same calculation and validation code as the editor. Give an agent a one-hour, revocable grant for one project. Start read-only to inspect a job, reconcile quantities or export an estimate. An editing grant supports previews and revision-checked writes. Accepting a bid option in the desktop app makes the project read-only for agents.

[Optional AI helpers](docs/guide.md) can suggest a measurement type or flag a scope question. You see the text and approve each request first. Measurements and prices come from geometry and rates, never from the model.

## Development

The measurement engine, views and MCP protocol are written in Blood. Blood Web renders the workspace with Loom styling. Electron hosts the sandboxed UI, file decoders, print services and SQLite store.

```sh
blood check
blood lint
blood test --engine native
npm run build -- --release
npm test
npm run test:desktop
npm run package
```

The desktop tests need a display and use temporary profiles. [Packaging](docs/packaging.md) targets macOS, Windows and Linux on x64 and arm64. Bundles are unsigned. See [AGENTS.md](AGENTS.md) for the source layout and [DESIGN.md](DESIGN.md) for interface conventions.

## License

[MIT](LICENSE). Packaged builds include notices for bundled dependencies.
