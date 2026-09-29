"""Build Matchbox_BOM.xlsx: raw materials for the manually tuned L-network
plasma matchbox (RF-BOM-13M56-001, Section E), in the same column format as
BOM_plasma_chamber_updated_quantities.xlsx (System | item | Specification |
quantity | cost( 1 qty ) | link), plus a price-source note per row.

Prices and links come from web search results on 29 Sep 2026. The shop pages
themselves could not be opened from the build environment, so every price
must be re-checked on the linked page before ordering."""
from openpyxl import Workbook
from openpyxl.styles import Font, PatternFill, Alignment, Border, Side

S = "E. Matchbox"

# (item, specification, quantity, cost of 1 qty in Rs (None = quote only), link, price note)
# Every link is an Indian seller or an Indian marketplace.
rows = [
    ("E1: C_tune (shunt)",
     "Vacuum variable capacitor, 100-1000 pF, 5-10 kV (Gursons Enterprises, Delhi). Needs 290-1150 pF: add one "
     "spare 120 pF 3 kV KEMET C1812C121JHGACTU from the generator BOM (Cs/Cp row, 6 spares) in parallel to reach "
     "about 220-1120 pF. Sees about 100 V pk, 7 A rms; one end to chassis",
     1, None, "https://www.tradeindia.com/products/vacuum-variable-capacitor-c489523.html",
     "QUOTE ONLY: no price shown. Ask for the RF current rating (needs at least 7 A rms at 13.56 MHz) and shaft "
     "diameter. For budgeting only: used Comet CVUN-1500AC/4 units (the GLVAC CKTB1500/4/85N1 equivalent) sell "
     "abroad for about US$220-250."),
    ("E2: C_load (series)",
     "Vacuum variable capacitor, needs 32-214 pF and at least 5 kV pk (3.7 kV across, both ends live). "
     "Schematic parts: GLVAC CKTB250/15/94N1 or Comet CVUN-250AC/15-BAJA (25-250 pF, 15 kV)",
     1, None, "https://www.indiamart.com/proddetail/vacuum-variable-capacitor-6478140448.html",
     "QUOTE ONLY: Arun Engineers & General Suppliers (Delhi) lists vacuum variable capacitors with no price; send "
     "them the 25-250 pF, 15 kV spec. For budgeting only: used CVUN-250AC/15 units sell abroad for about US$130-170."),
    ("E3: Coil former",
     "Clear acrylic tube, 38 mm OD x 30 mm ID x 300 mm (cut to about 110 mm)",
     1, 599, "https://www.amazon.in/Hanture-Acrylic-Length-Plexiglass-Lucite/dp/B095X41S4V",
     "Rs 599 (MRP Rs 999). 38 mm OD makes the coil about 40 mm across, about 10 % more inductance than the 38 mm "
     "design, so re-find the taps. Acrylic is lossier than PTFE at kV RF: if it warms, use it only as a winding "
     "mandrel and support the coil on PTFE strips cut from the PTFE rod below."),
    ("B4: Coil wire",
     "Bare copper wire, 99.9 %, 2 mm (14 gauge), 5 m (POWER HUB). Coil needs about 3.5 m (22 turns at about 40 mm plus leads)",
     1, 525, "https://www.amazon.in/copper-wire-2mm/s?k=copper+wire+2mm",
     "Rs 525 for 5 m (MRP Rs 999). Link is the Amazon.in search page: pick the POWER HUB 2 mm, 5 m listing. "
     "Bulk option: 2 mm copper wire Rs 645/kg on IndiaMART (https://www.indiamart.com/proddetail/2mm-copper-wire-27155886948.html)."),
    ("Tap strap + output strap",
     "Copper flat bar, 99 % pure, 3 mm x 15 mm x 250 mm (VAKOOBA). One bar cut into the 2 tap straps, one bar for "
     "the short output strap to the chamber electrode",
     2, 580, "https://www.amazon.in/VAKOOBA-pure-Copper-250mm-Strip/dp/B07XRWCZ5D",
     "Rs 580 each (MRP Rs 2,000). No 1 mm strip was found on an Indian shop with a price; 3 mm is stiffer but fine "
     "for short bolted straps. Longer strap: copper strip Rs 1,500/kg on IndiaMART "
     "(https://www.indiamart.com/proddetail/copper-strips-for-electrical-23251100948.html)."),
    ("E4: Enclosure",
     "Sheet-metal enclosure, 300 (H) x 300 (W) x 150 (D) mm, 1.2 mm MS, powder coated. Gives the 40 mm coil at "
     "least one coil diameter (about 40 mm) to walls and lid",
     1, 1400, "https://www.indiamart.com/proddetail/sheet-metal-enclosure-box-300mm-h-x-300mm-w-x-150mm-d-1-2mm-thickness-ms-powder-coated-2849753613748.html",
     "Rs 1,400 per piece. Scrape the powder coat at the earth stud, N connector and lid so the box is one continuous "
     "ground. The Hammond 1550G in the generator BOM (55 mm deep) is too shallow for the coil."),
    ("E7: Input connector",
     "N-type female, 4-hole flange panel mount, 50 ohm (pack of 2). Input only; the output goes by strap, not coax",
     1, 495, "https://netboon.com/product/n-female-4-holes-flange-panel-chassis-mount-connector/",
     "Rs 495 per pack of 2 (Netboon, Bhopal; price from RF_Generator_Parts_List.xlsx row J3). The J3 pack already "
     "has one spare connector: if you use it, this row costs nothing."),
    ("W2: Coax cable",
     "RG-58 coaxial cable, N male to N male, 50 ohm, 1 m. Second hop: F5 meter to matchbox input (W1 in the "
     "generator BOM covers amplifier to F5)",
     1, 399, "https://netboon.com/product/rg58-coaxial-cable-with-n-male-to-n-male-connector/",
     "Rs 399 (Netboon; price from RF_Generator_Parts_List.xlsx row W1)."),
    ("F5: Power / SWR meter",
     "RF power / SWR meter, 1.8-520 MHz, 0-200 W (4/20/200 W ranges), forward and reflected, SO-239 connectors, "
     "insertion loss under 0.3 dB (Caltronix)",
     1, 20000, "https://www.indiamart.com/proddetail/vhf-rf-swr-power-meter-4920454612.html",
     "Rs 20,000 per piece. It shows forward and reflected power but has no electrical output; the reflected-power "
     "trip that folds the main rail uses the on-board coupler CPL1 already in the generator BOM."),
    ("F5 adapters",
     "Adapter, N female to UHF PL-259 male, 50 ohm (connects the N-N cables to the meter's SO-239 sockets)",
     2, None, "https://www.indiamart.com/netboon/",
     "QUOTE ONLY: no Indian listing with a price was found for this exact adapter. Netboon lists N-UHF adapters "
     "(N male-UHF male and N female-UHF female, Rs 377-388 per pack of 2) but not this one; ask Netboon or Caltronix "
     "to supply the meter with N adapters."),
    ("E5: Insulated shafts",
     "Epoxy glass-fibre (FR4 type) rod, 6 mm, cut to length between capacitor and front panel (the insulating part of each shaft)",
     1, 155, "https://www.indiamart.com/proddetail/epoxy-resin-fiberglass-rods-15237310612.html",
     "Rs 155 per kg (quantity is 1 kg; the seller's minimum order may be higher). Two shafts need only about 0.4 m."),
    ("E5: Shaft couplers",
     "Aluminium flexible shaft coupling, 6.35 mm (capacitor shaft, 1/4 in) to 6 mm (fibreglass rod), 19 mm OD x 25 mm",
     2, 83, "https://www.flyrobo.in/6mm-x-6.35mm-aluminum-flexible-shaft-coupling",
     "Rs 83 each (MRP Rs 149). Metal is fine here: it sits on the capacitor side and the fibreglass rod provides "
     "the insulation. Check the Indian capacitors' shaft size first."),
    ("E5: Knobs",
     "Bakelite knob, 31 mm, for 6 mm shaft, with grub screw (fits the fibreglass rod)",
     2, 62, "https://www.sunrom.com/p/31mm-bakelite-knob-for-for-6mm-shaft-encoders-pots",
     "Rs 62 each (1-49 pcs), Sunrom, Ahmedabad."),
    ("E5: Panel bearings",
     "Flanged ball bearing F696ZZ, 6 mm bore x 15 mm OD x 5 mm; supports each 6 mm rod in the front panel",
     2, 32, "https://robokits.co.in/3d-printer/accessories/f696zz-flanged-shielded-deep-groove-ball-bearing",
     "Rs 32 each, RoboKits India. Optional: a plain drilled hole also works."),
    ("E6: Lid interlock",
     "MC-38 magnetic door switch, normally closed, 100 mA / 200 V DC",
     1, 35, "https://robu.in/product/mc-38-wired-door-window-sensor-magnetic-switch-home-alarm-system/",
     "Rs 35, Robu. 100 mA rating: wire it into the driver enable / supply shut-down input, not in series with the 61.5 V rail."),
    ("E8: Discharge stick",
     "Fibreglass earth discharge rod with earthing lead (11 kV and up)",
     1, 1400, "https://www.indiamart.com/proddetail/discharge-rods-8404983773.html",
     "Rs 1,400 per unit."),
    ("HV standoffs + coil supports",
     "PTFE (Teflon) rod, 20 mm OD x 1 m. Cut 4 standoffs of about 50 mm for E2 and the coil, drill and tap M4 at "
     "both ends; the rest makes coil support strips and spares",
     1, 1560, "https://www.amazon.in/Invento-Teflon-Smooth-1000mm-Projects/dp/B07FYD9TDY",
     "Rs 1,560. Alternative: porcelain standoff insulators, 11 kV, Rs 36 each but minimum order 50 "
     "(https://www.indiamart.com/twintrackengineering/porcelain-standoff-insulator.html)."),
    ("Earth stud",
     "M6 x 20 mm bolt and nut set (20 pcs); one bolt is the earth stud, others for lug connections",
     1, 107, "https://robu.in/product/easymech-m6x20mm-chhd-bolt-and-nut-set-20pcs/",
     "Rs 107, Robu, listed OUT OF STOCK. In stock: M6 x 15 mm socket-head set, 12 pcs, Rs 230 "
     "(https://robu.in/product/easymech-set-of-m6-x-15mm-socket-head-cap-allen-bolt-and-nut-12-pcs/)."),
    ("Earth wire",
     "Green/yellow earthing wire, 1.5 sq mm; bonds chamber wall and enclosure to the earth stud (quantity in metres)",
     2, 20, "https://www.indiamart.com/proddetail/yellow-green-earthing-wire-2853040235955.html",
     "Rs 20 per metre (seller may sell only full rolls)."),
    ("Mounting screws",
     "M4 x 16 mm bolt, nut and washer set (20 pcs) for standoffs, capacitor flanges and connector",
     1, 38, "https://robu.in/product/easymech-m4-x-16mm-chhd-bolt-nut-and-washer-set-20-pcs/",
     "Rs 38, Robu."),
    ("Mounting washers",
     "M4 stainless-steel plain washers (50 pcs)",
     1, 141, "https://robu.in/product/easymech-m4-ss-plain-washer-50pcs/",
     "Rs 141, Robu."),
]

# Buy only if the chamber does not already have a suitable part
optional = [
    ("Electrode feedthrough (only if the chamber lacks one)",
     "Vacuum electrical feedthrough, KF40 flange (Sri Divya Enterprises, Bengaluru). The electrode can reach "
     "about 5 kV pk, so it must be rated 10 kV or more and carry about 7 A rms at 13.56 MHz",
     1, 7500, "https://www.indiamart.com/sri-divyaenterprises/vacuum-electrical-feed-through.html",
     "Rs 7,500 per piece; its voltage rating is not stated, so confirm before ordering. M.S. Enterprises "
     "(Secunderabad) makes HV feedthroughs up to 20 kV, quote only "
     "(https://www.indiamart.com/ms-enterprises-telangana/high-vacuum-feedthrough.html). Check the chamber's "
     "existing feedthrough first."),
]

thin = Side(style="thin", color="999999")
box = Border(top=thin, bottom=thin, left=thin, right=thin)
wrap = Alignment(wrap_text=True, vertical="top")

wb = Workbook()
ws = wb.active
ws.title = "Matchbox BOM"
ws.append([None, "Plasma matchbox (RF-BOM-13M56-001, Section E): raw materials, Indian sellers only"])
ws.cell(1, 2).font = Font(bold=True)
hdr = ["System", "item", "Specification", "quantity", "cost( 1 qty )", "link", "Price source / notes"]
ws.append(hdr)
for c in ws[2]:
    c.font = Font(bold=True)
    c.fill = PatternFill("solid", fgColor="D9D9D9")
    c.border = box


def put(r):
    ws.append([S, *r])
    for c in ws[ws.max_row]:
        c.alignment = wrap
        c.border = box
    ws.cell(ws.max_row, 5).number_format = "#,##0.00"


first = ws.max_row + 1
for r in rows:
    put(r)
last = ws.max_row

ws.append([])
ws.append([None, "Optional"])
ws.cell(ws.max_row, 2).font = Font(bold=True)
ofirst = ws.max_row + 1
for r in optional:
    put(r)
olast = ws.max_row

ws.append([])
tot = [
    ("Total of priced rows, main list (Rs, before shipping and GST; E1, E2 and the F5 adapters are quote-only and not included)", f"=SUMPRODUCT(D{first}:D{last},E{first}:E{last})"),
    # first total lands two rows below the optional block (one blank row between)
    ("Total including optional items (Rs)", f"=E{olast + 2}+SUMPRODUCT(D{ofirst}:D{olast},E{ofirst}:E{olast})"),
]
for label, f in tot:
    ws.append([None, None, label, None, f])
    ws.cell(ws.max_row, 3).font = Font(bold=True)
    ws.cell(ws.max_row, 5).font = Font(bold=True)
    ws.cell(ws.max_row, 5).number_format = "#,##0.00"

ws.append([])
for note in (
    "cost( 1 qty ) is in Rs for one unit or one pack as described in Specification. A blank cost means the seller shows no price (quote only).",
    "Prices and links come from web search results on 29 Sep 2026. The shop pages could not be opened from the build "
    "environment, so re-check each price and stock status on the linked page before ordering.",
    "E1 and E2 are the costliest parts and have no public Indian price: get quotes before fixing the budget. "
    "Test them on arrival (capacitance range, smooth rotation, no vacuum loss).",
):
    ws.append([None, None, note])
    ws.cell(ws.max_row, 3).alignment = wrap

for col, w in zip("ABCDEFG", (14, 26, 70, 10, 14, 50, 80)):
    ws.column_dimensions[col].width = w
ws.freeze_panes = "A3"
wb.save("Matchbox_BOM.xlsx")
print("saved", len(rows), "main rows +", len(optional), "optional")
