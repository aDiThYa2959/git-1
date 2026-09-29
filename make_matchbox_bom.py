"""Build Matchbox_BOM.xlsx: raw materials for the manually tuned L-network
plasma matchbox (RF-BOM-13M56-001, Section E), in the same column format as
BOM_plasma_chamber_updated_quantities.xlsx (System | item | Specification |
quantity | cost( 1 qty ) | link)."""
from openpyxl import Workbook
from openpyxl.styles import Font, PatternFill, Alignment, Border, Side

S = "E. Matchbox"
# (item, specification, quantity, cost per qty (None = quote needed), link / shop)
USD = "$C$1"
rows = [
    ("E1: C_tune (shunt)", "GLVAC CKTB1500/4/85N1 vacuum variable capacitor (150-1500 pF, 4 kV, 85 A), needs 290-1150 pF; one end to chassis (confirm flange end with GLVAC)", 1, None, "https://www.glvac.com/products/product/vacuum-capacitor/variable-vacuum-capacitor/variable-vacuum-capacitor-details", "No price found. Other GLVAC CKTB models list at about US$1,236-2,873 (search result); request a quote. Alternative seller: https://pentalabs.com/products/cktb-series-variable-capacitors"),
    ("E2: C_load (series)", "Comet CVUN-250AC/15-BAJA vacuum variable capacitor, 25-250 pF, 15 kV pk (needs 32-214 pF, 3.7 kV across, both ends live). GLVAC CKTB250/15/94N1 is the alternative", 1, "=449*" + USD, "https://mgs4u.com/product/250-pf-15-kv-peak-comet-cvun-250ac-15-baja-variable-vacuum-capacitor/", "US$449 on MGS4U, listed OUT OF STOCK; converted at the rate in C1. Page not opened (site blocked here)."),
    ("E3: Coil former", "Insulating former (PTFE / PP / G10 tube), 38 mm coil diameter, long enough for 22 turns plus tap", 1, None, "https://www.beeplastic.com/collections/fr-4-g10-fiberglass-epoxy-sheets", "G10/FR4 supplier (India); tube size and price not confirmed"),
    ("B4: Coil wire", "Bare copper wire, 2 mm, solid; about 3.5 m (22 turns x 38 mm Ø + leads) = about 0.1 kg. Quantity is in kg", 0.1, 645, "https://www.indiamart.com/proddetail/2mm-copper-wire-27155886948.html", "Rs 645/kg on IndiaMART (search result); minimum order likely larger. Silver plating not priced. Gauge for about 7 A rms is my estimate."),
    ("Tap strap", "Bolted copper link with M4/M5 bolts and nuts, picks turn 12 (tap A) or turn 22 (tap B)", 2, None, "", "Make from offcut of the coil wire / copper strap; no listing"),
    ("E4: Enclosure", "Grounded metal box, at least about 150 x 150 x 120 mm inside (coil 38 mm Ø plus about 40 mm clearance each side). Hammond 1550G (222x146x55) is too shallow", 1, None, "", "No suitable priced listing found. Reference: Hammond 1550Q is Rs 562.35 on element14 India but far too small."),
    ("E7: Input connector", "N-type female, 4-hole flange panel mount, 50 ohm, nickel-plated brass (input only)", 1, 299, "https://www.tradeindia.com/products/n-female-4-holes-flange-panel-chassis-mount-connector-8501046.html", "Rs 299 (Netboon listing on TradeIndia, search result)"),
    ("E5: Insulating shaft rod", "G10/FR4 fibreglass rod, about 1/4 in (6.35 mm), cut to length as insulated shaft extension", 2, None, "https://www.beeplastic.com/products/6-8-10-20-25-30-45mm-imported-fr4-insulating-rod", "India seller; price per rod not clear in search result. US option eplastics 0.312 in rod about US$4.48: http://www.eplastics.com/G10-FR4-Glass-Epoxy-Fiberglass-Rod"),
    ("E5: Shaft couplers", "Insulating shaft coupler (or fit the G10 rod with set screws), 1/4 in bore, to suit CKTB shafts", 2, None, "", "Metal 6.35 mm couplers are common (about US$6.59 on eBay) but are not insulating; not used"),
    ("E5: Knobs", "Panel knobs for 1/4 in (6.35 mm) shaft, insulating (plastic)", 2, None, "https://robu.in/product-category/mechanical-parts-and-tools/", "No exact listing found"),
    ("E6: Lid interlock", "Normally-closed magnetic door sensor (MC-38 type) for the lid; low-current interlock only", 1, 35, "https://robu.in/product-tag/door-sensor/", "Rs 35 on Robu (search result); check its contact rating fits the interlock circuit"),
    ("E8: Discharge stick", "Grounding / discharge stick with earthing lead", 1, None, "", "No listing found; can be made from an insulated rod and a resistor-limited earth lead"),
    ("F5: Directional coupler", "Dual directional coupler, 50 ohm, forward and reflected outputs, at least 100 W at 13.56 MHz. Preferred: Fairview / EMC Shop DC1G-100 (10 kHz-1 GHz, 100 W) at US$2,975; cheaper: Precise RF DDC545 from US$260 (power and frequency rating NOT verified)", 1, "=260*" + USD, "https://preciserf.com/shop/ddc545-dual-directional-coupler/", "US$260 'from' price, unverified. Priced alternative: https://theemcshop.com/rf-test-equipment/dc1g-100-10-khz-1-ghz-100-watt-dual-directional-coupler/ (US$2,975). The on-board coupler CPL1 in the generator BOM may replace this."),
    ("Standoffs (HV)", "Insulated standoffs (PTFE / ceramic) for E2 and the coil, rated for several kV", 4, None, "https://robu.in/product-category/mechanical-parts-and-tools/nuts-bolts-and-spacers/spacer-and-standoff/", "Only nylon M3 spacers found on Robu; HV-rated standoffs need a quote"),
    ("Output strap", "Short wide copper strap (not in original BOM)", 1, None, "", "Cut from copper sheet / strap; no listing"),
    ("Electrode feedthrough", "Chamber electrode feedthrough rated >=5 kV pk (not in original BOM)", 1, None, "", "Check the existing chamber part"),
    ("Earth stud", "M6 earth stud with lug and star washers", 1, None, "", "Hardware store; no listing"),
    ("Earth wire", "Green/yellow earth wire, 16 AWG, 0.5 m", 1, None, "", "Hardware store; no listing"),
    ("Mounting hardware", "M3/M4 screws, nuts and washers", 1, None, "", "Hardware store; no listing"),
]

wb = Workbook()
ws = wb.active
ws.title = "Matchbox BOM"
hdr = ["System", "item", "Specification", "quantity", "cost( 1 qty )", "link", "Price source / notes"]
ws.append([None, "USD to INR rate", 96.17, None, None, None, "Rate used in RF_Generator_Parts_List.xlsx (Trading Economics, 28 Sep 2026)"])
ws.append(hdr)
thin = Side(style="thin", color="999999")
for c in ws[2]:
    c.font = Font(bold=True)
    c.fill = PatternFill("solid", fgColor="D9D9D9")
    c.border = Border(top=thin, bottom=thin, left=thin, right=thin)
for r in rows:
    ws.append([S, r[0], r[1], r[2], r[3], r[4], r[5]])
last = ws.max_row
for row in ws.iter_rows(min_row=3, max_row=last):
    for c in row:
        c.alignment = Alignment(wrap_text=True, vertical="top")
        c.border = Border(top=thin, bottom=thin, left=thin, right=thin)
ws.cell(last + 2, 3, "Total of priced items only (Rs, before shipping and GST)").font = Font(bold=True)
ws.cell(last + 2, 5, f"=SUMPRODUCT(D3:D{last},E3:E{last})")
ws.cell(last + 4, 3, "Costs are in Rs. Blank cost = no price found; get a quote. Links come from web search results; shop pages were not opened (site access blocked here), so check each before ordering.")
for col, w in zip("ABCDEFG", (14, 24, 80, 10, 14, 50, 70)):
    ws.column_dimensions[col].width = w
wb.save("Matchbox_BOM.xlsx")
print("saved", last - 2, "rows")
