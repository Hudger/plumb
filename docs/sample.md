# Juniper House - sample plan geometry

Juniper House is a fictional project drawn for Plumb. The source sheets contain no measured work. Plumb draws each colored measurement over the sheet at the coordinates below.

| File | Sheet | Content |
|---|---|---|
| assets/sample-ground.svg | A101 | Ground floor plan, Rev 0 |
| assets/sample-revision.svg | A102 | Ground floor plan, Rev 1 - kitchen extension shifted north, doors relocated |
| assets/sample-detail.svg | A501 | Section A-A through kitchen extension and living room, with south elevation context (Rev 1 geometry) |

## Conventions

- SVG viewBox is 0 0 1200 840 on every sheet, landscape, full white page.
- Coordinate convention: 10 drawing units = 1'-0". Areas in square feet are therefore units-squared / 100.
- Plan coordinates: x increases east, y increases south. North is up on A101/A102. On A501 north is to the left.
- Room polygons are listed clockwise from the north-west corner. They follow interior wall faces except for the bedroom allowance below.
- Door and window opening endpoints lie on the stated wall faces. Leaf, hinge and arc coordinates are exact in the tables below and match the drawn geometry.
- Monochrome only: black and grey technical linework on white. No scripts, links, remote assets or embedded images.

## Calibration (two-point known distances)

| Sheet | From | To | Units | Real distance |
|---|---|---|---|---|
| A101 | (260, 180) | (700, 180) | 440 | 44'-0" |
| A101 | (260, 180) | (260, 460) | 280 | 28'-0" |
| A102 | (260, 180) | (700, 180) | 440 | 44'-0" (main house) |
| A102 | (260, 100) | (260, 460) | 360 | 36'-0" (including extension) |
| A501 | (300, 618) | (660, 618) | 360 | 36'-0" |
| A501 | (950, 347) | (950, 548) | 201 | 20'-1" |

## Check the bedroom partition

On both plans the printed bedroom depth is 10′10″, but the drawn wall
faces are at y=294 and y=394, only 10′ apart. The sample estimate follows
the printed size and carries carpet to y=286, including the 8-unit
partition. The tables below reproduce that estimate. A takeoff to the
visible faces gives **146 ft²** in the bedroom and **286.16 ft²** of
carpet including the study, **11.68 ft² less**. Confirm which scope to
price rather than counting both.

## Rooms - A101

| Room | Polygon vertices (x, y) | Interior size | Area |
|---|---|---|---|
| Kitchen | (270, 190); (416, 190); (416, 306); (270, 306) | 14'-7" x 11'-7" | 169.36 sq ft |
| Dining | (424, 190); (536, 190); (536, 306); (424, 306) | 11'-2" x 11'-7" | 129.92 sq ft |
| Study | (544, 190); (690, 190); (690, 286); (544, 286) | 14'-7" x 9'-7" | 140.16 sq ft |
| Living Room | (270, 314); (416, 314); (416, 450); (270, 450) | 14'-7" x 13'-7" | 198.56 sq ft |
| Foyer | (424, 314); (536, 314); (536, 450); (424, 450) | 11'-2" x 13'-7" | 152.32 sq ft |
| Bedroom | (544, 286); (690, 286); (690, 394); (544, 394) | 14'-7" x 10'-10" | 157.68 sq ft |
| Bath | (544, 402); (690, 402); (690, 450); (544, 450) | 14'-7" x 4'-10" | 70.08 sq ft |

Sum of sample floor allowances: 1018.08 sq ft.

### First three adjacent fills to seed

Kitchen, Dining and Living Room share partitions and form an L. Seed these exact polygons first:

```text
Kitchen: [(270, 190), (416, 190), (416, 306), (270, 306)]
Dining: [(424, 190), (536, 190), (536, 306), (424, 306)]
Living Room: [(270, 314), (416, 314), (416, 450), (270, 450)]
```

## Rooms - A102 (Rev 1)

Only the Kitchen polygon changes. The extension adds the rectangle (270, 110) to (416, 190) - 146 x 80 units = 116.80 sq ft - north of the former kitchen north wall; the former wall segment from (270, 185) to (416, 185) is drawn dashed as removed. All other room polygons are unchanged from A101.

| Room | Polygon vertices (x, y) | Interior size | Area |
|---|---|---|---|
| Kitchen | (270, 110); (416, 110); (416, 306); (270, 306) | 14'-7" x 19'-7" | 286.16 sq ft |
| Dining | (424, 190); (536, 190); (536, 306); (424, 306) | 11'-2" x 11'-7" | 129.92 sq ft |
| Study | (544, 190); (690, 190); (690, 286); (544, 286) | 14'-7" x 9'-7" | 140.16 sq ft |
| Living Room | (270, 314); (416, 314); (416, 450); (270, 450) | 14'-7" x 13'-7" | 198.56 sq ft |
| Foyer | (424, 314); (536, 314); (536, 450); (424, 450) | 11'-2" x 13'-7" | 152.32 sq ft |
| Bedroom | (544, 286); (690, 286); (690, 394); (544, 394) | 14'-7" x 10'-10" | 157.68 sq ft |
| Bath | (544, 402); (690, 402); (690, 450); (544, 450) | 14'-7" x 4'-10" | 70.08 sq ft |

Sum of sample floor allowances: 1134.88 sq ft.

## Line runs

### Primary run - kitchen counter front edge, A101

The drawn counter front faces lie on this polyline: east end of the north run, west along the north counter to the west-counter corner, then south along the west counter.

Points: (384, 216) -> (296, 216) -> (296, 306)

| Segment | From | To | Length (units) | Length |
|---|---|---|---|---|
| 1 | (384, 216) | (296, 216) | 88 | 8'-10" |
| 2 | (296, 216) | (296, 306) | 90 | 9'-0" |

Total: 178 units = 17'-10".

### Revised runs - A102

The north counter run is removed with the former north wall. The west counter run is unchanged; the new breakfast banquette front edge in the extension is:

| Segment | From | To | Length (units) | Length |
|---|---|---|---|---|
| 1 | (296, 216) | (296, 306) | 90 | 9'-0" |

Total: 90 units = 9'-0".

| Segment | From | To | Length (units) | Length |
|---|---|---|---|---|
| 1 | (276, 134) | (370, 134) | 94 | 9'-5" |

Total: 94 units = 9'-5".

### Supplementary run - exterior outer face

A101 outer face (260, 180) -> (700, 180) -> (700, 460) -> (260, 460) -> close:

| Segment | From | To | Length (units) | Length |
|---|---|---|---|---|
| 1 | (260, 180) | (700, 180) | 440 | 44'-0" |
| 2 | (700, 180) | (700, 460) | 280 | 28'-0" |
| 3 | (700, 460) | (260, 460) | 440 | 44'-0" |
| 4 | (260, 460) | (260, 180) | 280 | 28'-0" |

Total: 1440 units = 144'-0".

A102 outer face (260, 100) -> (424, 100) -> (424, 180) -> (700, 180) -> (700, 460) -> (260, 460) -> close:

| Segment | From | To | Length (units) | Length |
|---|---|---|---|---|
| 1 | (260, 100) | (424, 100) | 164 | 16'-5" |
| 2 | (424, 100) | (424, 180) | 80 | 8'-0" |
| 3 | (424, 180) | (700, 180) | 276 | 27'-7" |
| 4 | (700, 180) | (700, 460) | 280 | 28'-0" |
| 5 | (700, 460) | (260, 460) | 440 | 44'-0" |
| 6 | (260, 460) | (260, 100) | 360 | 36'-0" |

Total: 1600 units = 160'-0".

## Door openings

### A101

| ID | Host | Opening endpoints | Width | Hinge | Leaf end (open) | Arc centre / radius | Swing into |
|---|---|---|---|---|---|---|---|
| D1 | South exterior wall | (444, 450) to (474, 450) | 3'-0" | (444, 450) | (444, 420) | (444, 450) / 30 | Foyer |
| D2 | Kitchen / Dining partition | (416, 242) to (416, 272) | 3'-0" | (416, 242) | (386, 242) | (416, 242) / 30 | Kitchen |
| D3 | Dining / Foyer partition | (452, 306) to (482, 306) | 3'-0" | (482, 306) | (482, 276) | (482, 306) / 30 | Dining |
| D4 | Living / Foyer partition | (416, 356) to (416, 386) | 3'-0" | (416, 356) | (386, 356) | (416, 356) / 30 | Living Room |
| D5 | Dining / Study partition | (536, 202) to (536, 232) | 3'-0" | (536, 202) | (506, 202) | (536, 202) / 30 | Dining |
| D6 | Foyer / Bedroom partition | (536, 344) to (536, 374) | 3'-0" | (536, 344) | (506, 344) | (536, 344) / 30 | Foyer |
| D7 | Bedroom / Bath partition | (554, 394) to (584, 394) | 3'-0" | (554, 394) | (554, 424) | (554, 394) / 30 | Bath |
| GD1 | South exterior wall | (280, 450) to (340, 450) | 6'-0" | - | - (sliding) | - | Patio |

### A102

Changed from A101: D2, D3, D4, D5, D6 and D7 are relocated; D1 and GD1 are unchanged; D8 is new.

| ID | Host | Opening endpoints | Width | Hinge | Leaf end (open) | Arc centre / radius | Swing into |
|---|---|---|---|---|---|---|---|
| D1 | South exterior wall | (444, 450) to (474, 450) | 3'-0" | (444, 450) | (444, 420) | (444, 450) / 30 | Foyer |
| D2 | Kitchen / Dining partition | (416, 262) to (416, 292) | 3'-0" | (416, 262) | (386, 262) | (416, 262) / 30 | Kitchen |
| D3 | Dining / Foyer partition | (442, 306) to (472, 306) | 3'-0" | (442, 306) | (442, 276) | (442, 306) / 30 | Dining |
| D4 | Living / Foyer partition | (416, 336) to (416, 366) | 3'-0" | (416, 336) | (386, 336) | (416, 336) / 30 | Living Room |
| D5 | Dining / Study partition | (536, 252) to (536, 282) | 3'-0" | (536, 252) | (506, 252) | (536, 252) / 30 | Dining |
| D6 | Foyer / Bedroom partition | (536, 364) to (536, 394) | 3'-0" | (536, 364) | (506, 364) | (536, 364) / 30 | Foyer |
| D7 | Bedroom / Bath partition | (620, 394) to (650, 394) | 3'-0" | (620, 394) | (620, 424) | (620, 394) / 30 | Bath |
| D8 | Kitchen extension east wall | (424, 150) to (424, 180) | 3'-0" | (424, 150) | (394, 150) | (424, 150) / 30 | Kitchen extension |
| GD1 | South exterior wall | (280, 450) to (340, 450) | 6'-0" | - | - (sliding) | - | Patio |

## Window openings

### A101 - 10 windows

| ID | Host | Opening on outer face | Opening on inner face | Width |
|---|---|---|---|---|
| W01 | North exterior wall - Kitchen | (300, 180) to (350, 180) | (300, 190) to (350, 190) | 5'-0" |
| W02 | North exterior wall - Dining | (452, 180) to (502, 180) | (452, 190) to (502, 190) | 5'-0" |
| W03 | North exterior wall - Study | (570, 180) to (640, 180) | (570, 190) to (640, 190) | 7'-0" |
| W04 | West exterior wall - Kitchen | (260, 220) to (260, 260) | (270, 220) to (270, 260) | 4'-0" |
| W05 | West exterior wall - Living Room | (260, 340) to (260, 380) | (270, 340) to (270, 380) | 4'-0" |
| W06 | South exterior wall - Living Room | (364, 460) to (404, 460) | (364, 450) to (404, 450) | 4'-0" |
| W07 | South exterior wall - Foyer sidelight | (484, 460) to (504, 460) | (484, 450) to (504, 450) | 2'-0" |
| W08 | South exterior wall - Bath | (600, 460) to (640, 460) | (600, 450) to (640, 450) | 4'-0" |
| W09 | East exterior wall - Study | (700, 220) to (700, 280) | (690, 220) to (690, 280) | 6'-0" |
| W10 | East exterior wall - Bedroom | (700, 330) to (700, 370) | (690, 330) to (690, 370) | 4'-0" |

### A102 - 12 windows

W01 is removed with the former kitchen north wall. W11, W12 and W13 are new in the kitchen extension. All other windows are unchanged.

| ID | Host | Opening on outer face | Opening on inner face | Width |
|---|---|---|---|---|
| W02 | North exterior wall - Dining | (452, 180) to (502, 180) | (452, 190) to (502, 190) | 5'-0" |
| W03 | North exterior wall - Study | (570, 180) to (640, 180) | (570, 190) to (640, 190) | 7'-0" |
| W04 | West exterior wall - Kitchen | (260, 220) to (260, 260) | (270, 220) to (270, 260) | 4'-0" |
| W05 | West exterior wall - Living Room | (260, 340) to (260, 380) | (270, 340) to (270, 380) | 4'-0" |
| W06 | South exterior wall - Living Room | (364, 460) to (404, 460) | (364, 450) to (404, 450) | 4'-0" |
| W07 | South exterior wall - Foyer sidelight | (484, 460) to (504, 460) | (484, 450) to (504, 450) | 2'-0" |
| W08 | South exterior wall - Bath | (600, 460) to (640, 460) | (600, 450) to (640, 450) | 4'-0" |
| W09 | East exterior wall - Study | (700, 220) to (700, 280) | (690, 220) to (690, 280) | 6'-0" |
| W10 | East exterior wall - Bedroom | (700, 330) to (700, 370) | (690, 330) to (690, 370) | 4'-0" |
| W11 | Extension north wall - Kitchen extension | (300, 100) to (380, 100) | (300, 110) to (380, 110) | 8'-0" |
| W12 | Extension west wall - Kitchen extension | (260, 130) to (260, 170) | (270, 130) to (270, 170) | 4'-0" |
| W13 | Extension east wall - Kitchen extension | (424, 122) to (424, 144) | (416, 122) to (416, 144) | 2'-2" |

## Count symbols

Centres are in sheet units. Chair facing is the direction the chair faces.

| Symbol | A101 count | A102 count |
|---|---|---|
| Single-leaf doors (D1-D7 / D1-D8) | 7 | 8 |
| Sliding glass doors (GD1) | 1 | 1 |
| Windows (incl. W07 sidelight) | 10 | 12 |
| Dining chairs | 6 | 6 |
| Breakfast chairs (extension) | 0 | 4 |
| Living armchairs | 2 | 2 |
| Study desk chair / Bedroom chair | 1 / 1 | 1 / 1 |
| Kitchen stools | 3 | 3 |
| Sofa / Bed | 1 / 1 | 1 / 1 |
| Ceiling lights and pendants | 6 | 7 |
| Trees | 4 | 4 |
| Shrubs | 32 | 27 |
| Sinks / Toilets / Tubs | 2 / 1 / 1 | 1 / 1 / 1 |

### Chairs - A101

| Symbol | Centre | Facing |
|---|---|---|
| Dining chair 1 | (443, 224) | east |
| Dining chair 2 | (443, 246) | east |
| Dining chair 3 | (443, 268) | east |
| Dining chair 4 | (512, 252) | west |
| Dining chair 5 | (512, 274) | west |
| Dining chair 6 | (480, 200) | south |
| Living armchair 1 | (287, 380) | east |
| Living armchair 2 | (377, 405) | west |
| Study desk chair | (654, 260) | east |
| Bedroom chair | (600, 378) | north |

### Chairs - A102

| Symbol | Centre | Facing |
|---|---|---|
| Dining chair 1 | (443, 214) | east |
| Dining chair 2 | (443, 234) | east |
| Dining chair 3 | (443, 254) | east |
| Dining chair 4 | (512, 214) | west |
| Dining chair 5 | (512, 234) | west |
| Dining chair 6 | (480, 280) | north |
| Living armchair 1 | (287, 380) | east |
| Living armchair 2 | (377, 405) | west |
| Study desk chair | (654, 260) | east |
| Bedroom chair | (600, 378) | north |
| Breakfast chair 1 | (310, 194) | north |
| Breakfast chair 2 | (338, 194) | north |
| Breakfast chair 3 | (368, 162) | west |
| Breakfast chair 4 | (284, 162) | east |

Kitchen stools (both revisions): (318, 288), (342, 288), (366, 288).

Sofa centre: (335, 423). Bed centre: (656, 344), head at east wall.

### Lights

A101 centres: (300, 234), (480, 218), (480, 272), (617, 268), (388, 342), (480, 335).

A102 centres: (300, 234), (480, 214), (480, 254), (617, 268), (388, 342), (480, 335), (324, 162) (last centre is the breakfast pendant at (324, 162)).

### Trees and shrubs

Tree canopy centres and radii (same both revisions): (140, 135) r=30, (755, 138) r=26, (755, 540) r=28, (150, 560) r=32.

A101 shrub centres:

- North bed: (280, 165), (320, 165), (360, 165), (400, 165), (440, 165), (480, 165), (520, 165), (560, 165), (600, 165), (640, 165), (680, 165).
- South bed: (518, 478), (545, 478), (572, 478), (599, 478), (626, 478), (653, 478), (680, 478).
- West bed: (242, 210), (242, 248), (242, 286), (242, 324), (242, 362), (242, 400), (242, 438).
- East bed: (710, 210), (710, 248), (710, 286), (710, 324), (710, 362), (710, 400), (710, 438).

A102 shrub centres (North bed is shortened by the extension; other beds unchanged):

- North bed: (460, 165), (500, 165), (540, 165), (580, 165), (620, 165), (660, 165).
- South bed: (518, 478), (545, 478), (572, 478), (599, 478), (626, 478), (653, 478), (680, 478).
- West bed: (242, 210), (242, 248), (242, 286), (242, 324), (242, 362), (242, 400), (242, 438).
- East bed: (710, 210), (710, 248), (710, 286), (710, 324), (710, 362), (710, 400), (710, 438).

### Bath fixtures

A101: sink centres (605, 412) and (635, 412); toilet bowl centre (673, 427); tub corners (544, 424) to (614, 448).

A102: sink centre (564, 412); toilet bowl centre (603, 427); tub corners (620, 424) to (690, 448).

## Section A501 coordinates

Cut plane A-A is the vertical plane at plan x=343 on A101/A102, looking east. Plan stations map to section sheet x by sx = plan_y + 200, so the A102 extension north outer face (plan_y=100) is sx=300 and the south outer face (plan_y=460) is sx=660. The same 10 units = 1'-0" convention applies vertically, with finished floor top at sheet y=500. Levels below are height above finished floor.

A501 also carries a south elevation context above the section at the same scale, looking north, mapped by elevation_x = plan_x + 40 (south facade plan_x 260-700 at sheet x 300-740). Elevation levels: ridge y=127, eave y=185, finished floor y=280, grade y=300. The elevation shrub mass along the facade projects the south planting bed (plan centres (518, 478) to (680, 478)); it is not additional plants.

| Element | Section x range | Section y range | Level / station |
|---|---|---|---|
| Extension north wall | 300-310 | 425-500 | plan_y 100-110; 0 to 7'-6" |
| Extension shed roof | 300-380 | 412-426 | 8'-0" at north wall to 8'-10" at main wall |
| Main north wall header (over opening) | 380-390 | 405-425 | 7'-6" to 9'-6" |
| Main pitched roof | 360-680 | 347-409 | eave top y=401 (9'-11"), ridge y=347 (15'-4") |
| Ridge beam | 506-518 | 355-374 | centred on plan_y=310 partition |
| Ceiling joists | 380-660 | 410-416 | underside y=410 = 9'-0" |
| Kitchen / Living partition | 506-514 | 410-500 | plan_y 306-314 |
| Kitchen island counter | 452-476 | 470-500 | plan_y 252-276; counter height 3'-0" |
| Fireplace | 514-540 | 458-500 | plan_y 314-340; mantel y=458 |
| Coffee table | 568-592 | 485-500 | plan_y 368-392 |
| Sofa (section profile) | 610-636 | 470-500 | plan_y 410-436 |
| South exterior wall | 650-660 | 405-500 | plan_y 450-460; top plate y=405 = 9'-6" |
| Floor slab and finish | 300-660 | 496-512 | finish strip y=496-500 |
| Footings | 288-332, 368-402, 638-672 | 535-548 | -3'-6" to -4'-10" |
| South patio slab | 660-760 | 505-518 | top y=505 = -0'-6" |

Vertical dimension chain on A501 (sheet x=905): ridge y=347 to top plate y=405 = 5'-10"; top plate to finished floor y=500 = 9'-6"; finished floor to footing bottom y=548 = 4'-10". Horizontal chain (sheet y=585): extension depth 300-380 = 8'-0", main house 380-660 = 28'-0", overall 300-660 = 36'-0".
