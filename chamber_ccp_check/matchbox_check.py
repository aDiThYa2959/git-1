"""Matchbox check for the 13.56 MHz, 90-110 W argon CCP (BITS RF project).
Builds the load at the chamber feed from the GEC-anchored operating point (ccp_operating_point.py),
adds stray electrode-to-shield capacitance (50-186 pF) and feed-lead inductance (125-250 nH),
then tests L-match candidates (series L + series tune/DC-block cap, shunt load cap at the 50-ohm side).
Also prints Cregan's measured plasma loads for comparison. Needs numpy and scipy.
"""
import numpy as np, importlib.util, sys
import os
spec=importlib.util.spec_from_file_location('op',os.path.join(os.path.dirname(os.path.abspath(__file__)),'ccp_operating_point.py')); op=importlib.util.module_from_spec(spec); spec.loader.exec_module(op)
w=2*np.pi*13.56e6; Z0=50.0
def feed(Zp,Cs,Ll):   # plasma+sheath || stray C, then series lead L
    return 1/(1/Zp+1j*w*Cs)+1j*w*Ll
def need(Z):          # L-match: shunt C at 50-ohm side, series X toward load (R<50)
    R,X=Z.real,Z.imag
    Q=np.sqrt(Z0/R-1); Xse=Q*R-X; Csh=Q/(Z0*w)
    return Q,Xse,Csh
loads=[]
loads.append(('notes design point',5-70j))
# Cregan Table 5.1 (feed incl. his ~42 pF chamber stray)
for mag,ph,lab in ((93.7,-87.1,'Cregan 263mT 40W'),(87.0,-85.7,'Cregan 390mT 100W'),(89.2,-79.1,'Cregan 390mT 40W')):
    loads.append((lab,mag*np.exp(1j*np.radians(ph))))
# corrected C1: GEC-scaled plasma+sheath, then with stray C and lead L
for D in (127,114):
    for p in (0.25,0.5,1.0):
        for P in (90,110):
            r=op.operating_point(p,D,float(P)); Zp=r['R']+1j*r['X']
            for Cs in (50e-12,90e-12,186e-12):
                for Ll in (125e-9,250e-9):
                    loads.append((f'{D}mm {p}T {P}W Cs{Cs*1e12:.0f} L{Ll*1e9:.0f}',feed(Zp,Cs,Ll)))
# low-power start-up corner (inside GEC data range): 127 mm, 20 W
for p in (0.25,0.5,1.0):
    r=op.operating_point(p,127,20.0); Zp=r['R']+1j*r['X']
    for Cs in (50e-12,186e-12):
        loads.append((f'127mm {p}T 20W Cs{Cs*1e12:.0f} L125',feed(Zp,Cs,125e-9)))
rows=[(lab,Z)+need(Z) for lab,Z in loads]
print(f"{'load':38}{'R':>7}{'X':>8}{'Q':>6}{'Xse':>7}{'Csh pF':>8}")
for lab,Z,Q,Xse,Csh in rows[:4]:
    print(f"{lab:38}{Z.real:7.1f}{Z.imag:8.1f}{Q:6.2f}{Xse:7.0f}{Csh*1e12:8.0f}")
c1=[r for r in rows[4:] if 'W Cs' in r[0] and '20W' not in r[0]]
lo=[r for r in rows if '20W' in r[0]]
def summary(sel,name):
    R=[r[1].real for r in sel]; X=[r[1].imag for r in sel]; Xse=[r[3] for r in sel]; Csh=[r[4]*1e12 for r in sel]
    print(f"{name}: R {min(R):.1f}-{max(R):.1f} ohm, X {min(X):.0f} to {max(X):.0f} ohm, needed series X {min(Xse):.0f}-{max(Xse):.0f} ohm, shunt C {min(Csh):.0f}-{max(Csh):.0f} pF")
summary(c1,'C1-corrected feed, 90-110 W, 0.25-1 Torr, stray 50-186 pF, lead 125-250 nH')
for Cs in ('Cs50','Cs90','Cs186'):
    summary([r for r in c1 if Cs in r[0]],f'   only {Cs}')
summary(lo,'Start-up corner 20 W (127 mm)')
# notes' network: L=1.0 uH fixed, series tune cap up to 1000/1200 pF
for Ct_max in (1000e-12,1200e-12):
    Xmax=w*1e-6-1/(w*Ct_max)
    ok=[r for r in rows if r[3]<=Xmax and r[4]<=Ct_max]
    print(f"Notes' box (1.0 uH + series cap <= {Ct_max*1e12:.0f} pF, shunt <= {Ct_max*1e12:.0f} pF): max series X = {Xmax:.1f} ohm -> matches {len(ok)}/{len(rows)} loads")
    print("   design point 5-j70 needs series X", round(rows[0][3],1))
# candidate: L=2.2 uH with tune cap 25-250 pF (CVUN-250) or 10-1000 pF, load cap 30-1500 pF (CV1C-1500)
for L,(ctmin,ctmax) in ((2.2e-6,(25e-12,250e-12)),(2.2e-6,(10e-12,1000e-12)),(1.8e-6,(25e-12,250e-12)),(2.7e-6,(25e-12,250e-12))):
    Xhi=w*L-1/(w*ctmax); Xlo=w*L-1/(w*ctmin)
    ok=[r for r in rows if Xlo<=r[3]<=Xhi and 30e-12<=r[4]<=1500e-12]
    print(f"Candidate L={L*1e6:.1f} uH, tune {ctmin*1e12:.0f}-{ctmax*1e12:.0f} pF: series X {Xlo:.0f}..{Xhi:.0f} ohm, load cap 30-1500 pF -> matches {len(ok)}/{len(rows)}")
# stresses at 110 W for worst cases with L=2.2 uH
print("\nStress at 110 W with L = 2.2 uH (series branch current = sqrt(P/R)):")
for sel in (min(c1,key=lambda r:r[1].real), max(c1,key=lambda r:r[1].real), rows[0]):
    lab,Z,Q,Xse,Csh=sel; P=110
    I=np.sqrt(P/Z.real); XL=w*2.2e-6; XT=XL-Xse; Ct=1/(w*XT)
    Vin=np.sqrt(P*Z0)
    for Qu in (200,400):
        R0=XL/Qu; eta=Z.real/(Z.real+R0)
        print(f"  {lab:38} R={Z.real:.1f}: I_rms={I:.1f} A, V_L,rms={I*XL:.0f} V ({I*XL*1.414:.0f} pk), tune C={Ct*1e12:.0f} pF V_rms={I*XT:.0f} V ({I*XT*1.414:.0f} pk), shunt C={Csh*1e12:.0f} pF I_rms={Vin*w*Csh:.1f} A, Qu={Qu}: coil loss R0={R0:.2f} ohm eta={eta*100:.0f}%")
# notes' efficiency claim check with 1 uH but real feed R
print("\nNotes' coil (1.0 uH, Qu 200-300) with realistic feed R:")
for R in (1.3,2,3.8,5):
    for Qu in (200,300):
        R0=w*1e-6/Qu; print(f"  R={R}: Qu={Qu} eta={R/(R+R0)*100:.0f}%")
# pre-ignition: pure capacitance (stray + gap) behind lead L
for Cs in (50e-12,90e-12,186e-12):
    Cg=8.854e-12*np.pi*0.0635**2/0.025
    Z=1/(1j*w*(Cs+Cg))+1j*w*125e-9
    print(f"Pre-ignition load (stray {Cs*1e12:.0f} pF + gap {Cg*1e12:.1f} pF, lead 125 nH): X = {Z.imag:.0f} ohm (R~0)")

print("\nLoads the 2.2 uH / 25-250 pF / 30-1500 pF candidate misses:")
L=2.2e-6; Xhi=w*L-1/(w*250e-12); Xlo=w*L-1/(w*25e-12)
for r in rows:
    if not (Xlo<=r[3]<=Xhi and 30e-12<=r[4]<=1500e-12):
        print(f"  {r[0]:38} R={r[1].real:.2f} X={r[1].imag:.1f} needs series X {r[3]:.0f}, shunt {r[4]*1e12:.0f} pF")
# strike: series resonance with cold chamber
for Cs in (50e-12,90e-12,186e-12):
    Cg=8.854e-12*np.pi*0.0635**2/0.025; Xc=-1/(w*(Cs+Cg))+w*125e-9
    XT=w*2.2e-6+Xc   # tune-cap reactance magnitude needed so series branch resonates
    print(f"Strike, stray {Cs*1e12:.0f} pF: tune cap for series resonance = {1/(w*XT)*1e12:.0f} pF (with 2.2 uH); with 1.0 uH possible: {w*1e-6+Xc>0}")
