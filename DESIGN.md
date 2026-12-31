---
version: alpha
name: Plumb
description: A desktop plan table for measuring, auditing and pricing construction work.
colors:
  primary: "#7342F4"
  on-primary: "#FFFFFF"
  neutral: "#F6F6F5"
  surface: "#FFFFFF"
  on-surface: "#18161D"
  muted: "#62606A"
  error: "#B82842"
typography:
  headline:
    fontFamily: Georgia
    fontSize: 25px
    fontWeight: 400
    lineHeight: 1.2
  body:
    fontFamily: Manrope
    fontSize: 13px
    fontWeight: 520
    lineHeight: 1.45
  label:
    fontFamily: Manrope
    fontSize: 13px
    fontWeight: 660
    lineHeight: 1.45
rounded:
  sm: 4px
  md: 7px
  lg: 12px
spacing:
  xs: 4px
  sm: 8px
  md: 16px
  lg: 24px
components:
  page:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.on-surface}"
  caption:
    textColor: "{colors.muted}"
    backgroundColor: "{colors.neutral}"
  button-primary:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.on-primary}"
    rounded: "{rounded.md}"
  input-error:
    textColor: "{colors.error}"
---
## Overview

Leave the drawing visible while the estimator changes a condition. Show costs
on a separate ruled sheet and link each measurement back to the drawing.

## Colors

The Loom desktop profile supplies both palettes. Violet identifies active tools.
The physical sheet stays white. Red and blue separate removed and added linework.
Pair every condition color with a shape, name and quantity.

| Dark surface | Ink | Muted | Action text |
| --- | --- | --- | --- |
| #0B0B0B | #F8F8F8 | #ABABAB | #BEA8FF |

## Typography

Use local Manrope and tabular figures. Use Georgia or the system serif for
the name, major headings and the price in the rail. Never load a remote font.

## Layout

The left rail holds sheets and work items. The plan gets the remaining space.
Keep tools above the plan and navigation below. At compact desktop widths
let the tools scroll rather than reducing the drawing to a thumbnail.

## Elevation & Depth

Use a single flat workspace. Only the paper, selection controls and dialogs float.

## Shapes

Use 7 px controls, 12 px dialogs and square paper. Mark handles are circular.

## Components

Compose controls with Loom Draft and Blood Web. Keep icons named. A native
dialog owns focus during edits. Keep the measurements legible on paper.

## Do's and Don'ts

Do keep raw drawing coordinates stable when zooming. Don't put estimates,
approvals or scale confirmation under the control of a prediction.
