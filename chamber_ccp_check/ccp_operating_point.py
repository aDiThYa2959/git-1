"""Chamber operating-point check for the 13.56 MHz, 90-110 W argon CCP (BITS RF project).
1) Lieberman short course (2015) capacitive-discharge method, pp. 76 and 83-87, validated on its Examples 1-2.
2) Measured GEC-cell data (Hargis et al., RSI 65, 140 (1994), Tables III-IV) scaled by electrode area to 90-110 W.
3) Lieberman & Savas bias split with area exponent q = 1-2.5.
Requires numpy and scipy. Run: python3 ccp_operating_point.py
"""
"""Lieberman short course (2015) capacitive-discharge equilibrium, pp. 76 and 83-87.
Symmetric homogeneous model, argon. Rate constants: Lieberman & Lichtenberg Table 3.3 fits."""
import numpy as np
from scipy.optimize import brentq
e=1.602177e-19; m=9.10938e-31; M=39.948*1.660539e-27; k=1.380649e-23; eps0=8.8541878e-12
TORR=133.322
def Kiz(T): return 2.34e-14*T**0.59*np.exp(-17.44/T)
def Kex(T): return 2.48e-14*T**0.33*np.exp(-12.78/T)
def Kel(T):
    L=np.log(T); return 2.336e-14*T**1.609*np.exp(0.0618*L**2-0.1171*L**3)
def Ec(T): return 15.76 + Kex(T)/Kiz(T)*12.14 + Kel(T)/Kiz(T)*3*m/M*T
def uB(T): return np.sqrt(e*T/M)
def vbar_e(T): return np.sqrt(8*e*T/(np.pi*m))

def hl_lowp(d,lam): return 0.86/np.sqrt(3+d/(2*lam))          # p.43, <100 mTorr
def hl_highp(d,T,nui): return (np.pi/d)*uB(T)/nui               # p.42, >100 mTorr

def solve(p_torr,l,A,f=13.56e6,P=None,Vrf=None,regime='auto',Tg=300.0,sm0=2e-3):
    """Specify either P (absorbed W) or Vrf (rf amplitude across discharge, = 2*Vs~)."""
    w=2*np.pi*f
    ng=p_torr*TORR/(k*Tg)
    lam=1/(330*p_torr)/100            # p.38, argon, m
    vi=np.sqrt(8*k*Tg/(np.pi*M)); nui=vi/lam
    use_high = (p_torr>=0.1) if regime=='auto' else (regime=='high')
    sm=sm0
    for _ in range(200):
        d=l-2*sm
        def hl_of(T): return hl_highp(d,T,nui) if use_high else hl_lowp(d,lam)
        T=brentq(lambda T: Kiz(T)/uB(T)-2*hl_of(T)/(ng*d),0.5,20)   # d_eff=d/2hl (p.46, 1-D)
        hl=hl_of(T); EcT=Ec(T); num=Kel(T)*ng
        cO=1.73*hl*(m/(2*e))*w**2*eps0*num*d*np.sqrt(T)*A   # P_Omega = cO*sqrt(Vs)
        cS=0.56*(m/(2*e))*w**2*eps0*vbar_e(T)*A             # P_s = cS*Vs (per sheath)
        el=lambda Vs: cO*np.sqrt(Vs)+2*cS*Vs
        if P is not None:
            Vs=brentq(lambda Vs: el(Vs)*(1+0.83*Vs/(EcT+2*T))-P,1e-3,1e5)
        else:
            Vs=Vrf/2
        ns=el(Vs)/(e*uB(T)*2*A*(EcT+2*T))
        Pabs=e*ns*uB(T)*2*A*(EcT+2*T+0.83*Vs)
        Vbar=0.83*Vs; Ji=e*ns*uB(T)
        sm_new=np.sqrt(0.82*eps0*np.sqrt(2*e/M)*Vbar**1.5/Ji)
        if abs(sm_new-sm)<1e-7: sm=sm_new; break
        sm=0.5*sm+0.5*sm_new
    Jrf=1.23*w*eps0*Vs/sm; Irf=Jrf*A
    Vrf_amp=2*Vs
    R=2*Pabs/Irf**2; X=-Vrf_amp/Irf
    return dict(p_mTorr=p_torr*1e3,regime='high-p' if use_high else 'low-p',ng=ng,lam_mm=lam*1e3,d_cm=d*100,hl=hl,Te=T,Ec=EcT,
                num=num,P_ohm=cO*np.sqrt(Vs),P_stoch2=2*cS*Vs,Vs_amp=Vs,Vrf_amp=Vrf_amp,Vpp=2*Vrf_amp,Ei=Vbar,
                ns=ns,n0=ns/hl,Ji_mAcm2=Ji*0.1,sm_mm=sm*1e3,Irf_A=Irf,Pabs=Pabs,R_ohm=R,X_ohm=X,
                P_ions=e*ns*uB(T)*2*A*0.83*Vs)


# Hargis et al., RSI 65, 140 (1994), Tables III (24 MHz cells) and IV (34 MHz cells), argon 20 sccm.
# columns: Vpp_ext [V], |Ve1| [V amplitude], phase [deg], |Ie1| [A], Vdc [V, magnitude of self-bias], P [W]
T3={13:[(75,57.0,-70.5,0.100,32.8,0.94),(100,74.7,-73.3,0.132,48.8,1.38),(150,116,-75.8,0.193,87.3,2.67),(200,153,-76.6,0.242,123,4.16)],
    33:[(75,57.4,-70.0,0.137,28.6,1.31),(100,76.6,-72.6,0.185,44.2,2.09),(150,117,-76.6,0.344,81.5,4.71),(200,155,-77.7,0.443,116,7.35)],
    66:[(75,59.3,-70.1,0.205,26.3,2.10),(100,79.1,-73.3,0.279,44.0,3.16),(150,121,-76.4,0.443,81.2,6.30),(200,161,-77.5,0.582,116,9.92)],
    133:[(75,60.3,-69.5,0.237,25.8,2.48),(100,81.3,-72.5,0.353,42.9,4.30),(150,124,-75.5,0.593,79.1,9.21),(200,165,-76.5,0.824,113,15.6)]}
T4={13:[(75,44.5,-71.5,0.071,19.0,0.49),(100,59.1,-75.9,0.100,30.7,0.72),(150,88.8,-79.7,0.154,56.9,1.22),(200,119,-81.8,0.202,83.2,1.70)],
    33:[(75,44.0,-70.3,0.093,15.0,0.68),(100,59.4,-73.9,0.141,26.9,1.15),(150,89.1,-77.5,0.225,52.6,2.16),(200,121,-80.3,0.311,80.7,3.18)],
    66:[(75,44.5,-68.9,0.108,11.5,0.84),(100,61.2,-71.9,0.181,24.1,1.68),(150,92.6,-76.3,0.314,51.8,3.40),(200,122,-79.2,0.431,78.5,4.93)],
    133:[(75,45.0,-66.4,0.137,11.2,1.20),(100,61.2,-70.7,0.228,23.0,2.28),(150,93.3,-75.1,0.403,50.3,4.62),(200,125,-76.9,0.556,76.3,7.18)]}
A_GEC=np.pi*(0.102/2)**2   # m^2, 81.7 cm^2
def data(pPa):
    return np.array(T3[pPa]+T4[pPa])

# ---------------------------------------------------------------------------
# 2. GEC-anchored operating window (Hargis 1994 Tables III-IV), scaled by electrode area
# ---------------------------------------------------------------------------
VF = 10.0   # floating potential estimate [V] (~4.7 Te, Te ~ 2 V)

def gec_fits(pPa):
    d = data(pPa); V = d[:,1]; I = d[:,3]; Vdc = d[:,4]; P = d[:,5]
    nP, laP = np.polyfit(np.log(V), np.log(P), 1)      # P = aP * V^nP
    nI, laI = np.polyfit(np.log(V), np.log(I), 1)      # I = aI * V^nI
    Va = (V + 2*VF + Vdc)/2; Vb = (V + 2*VF - Vdc)/2   # L&S eq. 14
    K1, K2 = np.polyfit(Va, Vb, 1)                     # Vb = K1*Va + K2  (L&S eq. 46-47 form); rho0 = 1/K1
    return dict(nP=nP, aP=np.exp(laP), nI=nI, aI=np.exp(laI), K1=K1, K2=K2, Pmax=P.max())

def operating_point(p_torr, D_mm, P_w, area_scale=1.0, q=1.0, Ecost=(60.0, 240.0)):
    """area_scale: our effective grounded area relative to a GEC-like cell (C6 sensitivity)."""
    pPa = {0.1:13, 0.25:33, 0.5:66, 1.0:133}[p_torr]
    f = gec_fits(pPa)
    A = np.pi*(D_mm/2000)**2; s = A/A_GEC
    V = (P_w/(s*f['aP']))**(1/f['nP']); I = s*f['aI']*V**f['nI']
    cph = 2*P_w/(V*I); R = (V/I)*cph; X = -(V/I)*np.sqrt(1-cph**2)
    rho = (1/f['K1'])*area_scale**q
    S = V + 2*VF; Va = (S - f['K2'])/(1 + 1/rho); Vb = f['K2'] + Va/rho
    flux = [P_w/(A*(2*E + Va + Vb))/10 for E in Ecost]      # mA/cm^2
    return dict(V=V, Vpp=2*V, I=I, phi=-np.degrees(np.arccos(cph)), R=R, X=X, Vdc=Va-Vb, Va=Va, Vb=Vb,
                flux=(min(flux), max(flux)), extrap=P_w/(s*f['Pmax']))

def feed_impedance(R, X, C_stray):
    w = 2*np.pi*13.56e6
    return 1/(1/(R+1j*X) + 1j*w*C_stray)

if __name__ == '__main__':
    print('1) Course method (pp. 83-87) vs the course worked examples (3 mTorr, l = 10 cm, A = 1000 cm^2)')
    for kw, label in ((dict(Vrf=500.0), 'Example 1 (Vrf = 500 V; course: Pabs 30.8 W, n0 4.23e15, Ei 208 V)'),
                      (dict(P=200.0),  'Example 2 (Pabs = 200 W; course: Vs~ 687 V, n0 1.14e16, Ei 570 V)')):
        r = solve(0.003, 0.10, 0.1, regime='low', sm0=1e-2, **kw)
        print(f"   {label}\n     ours: Te={r['Te']:.2f} V  Vs~={r['Vs_amp']:.0f} V  Pabs={r['Pabs']:.1f} W  n0={r['n0']:.2e}  Ei={r['Ei']:.0f} V  sm={r['sm_mm']:.1f} mm")
    print('\n   Course method on our chamber (114 mm, 30 mm gap, 100 W):')
    for p in (0.05, 0.1, 0.25, 0.5):
        r = solve(p, 0.030, np.pi*0.057**2, P=100.0)
        ok = r['d_cm'] > 0
        print(f"     {p*1000:.0f} mTorr: sheath {r['sm_mm']:.1f} mm each, bulk {r['d_cm']*10:.1f} mm, Vrf {r['Vrf_amp']:.0f} V" + ('' if ok else '  -> NOT PHYSICAL (sheaths wider than gap)'))
    print('\n2) GEC-anchored operating window, 90-110 W (V ranges), 100 W for the rest')
    for D in (127, 114):
        print(f'   Electrode {D} mm')
        for p in (0.1, 0.25, 0.5, 1.0):
            lo, mid, hi = (operating_point(p, D, P) for P in (90, 100, 110))
            print(f"     {p:>4} Torr: V {lo['V']:.0f}-{hi['V']:.0f} V amp | I {lo['I']:.1f}-{hi['I']:.1f} A | Z {mid['R']:.0f}{mid['X']:+.0f}j ohm | "
                  f"bias -{lo['Vdc']:.0f} to -{hi['Vdc']:.0f} V | Va {lo['Va']:.0f}-{hi['Va']:.0f} | Vb {lo['Vb']:.0f}-{hi['Vb']:.0f} V | "
                  f"flux {mid['flux'][0]:.1f}-{mid['flux'][1]:.1f} mA/cm2 | extrap x{lo['extrap']:.0f}-{hi['extrap']:.0f}")
    print('\n3) C6 sensitivity: 127 mm, 100 W, effective grounded area vs GEC, q = 1 / 1.75 / 2.5')
    for p in (0.25, 0.5):
        for a in (0.5, 1.0, 2.0):
            cells = []
            for q in (1.0, 1.75, 2.5):
                r = operating_point(p, 127, 100.0, area_scale=a, q=q)
                cells.append(f"q={q}: Va {r['Va']:.0f} Vb {r['Vb']:.0f} bias -{r['Vdc']:.0f}")
            print(f"   {p} Torr, area x{a}: " + ' | '.join(cells))
    print('\n4) Load at the electrode feed incl. stray shunt C (100 W)')
    for D, p in ((127, 0.25), (127, 0.5), (127, 1.0), (114, 0.5)):
        r = operating_point(p, D, 100.0)
        z1 = feed_impedance(r['R'], r['X'], 90e-12); z2 = feed_impedance(r['R'], r['X'], 186e-12)
        print(f"   {D} mm, {p} Torr: {z1.real:.1f}{z1.imag:+.0f}j (90 pF) | {z2.real:.1f}{z2.imag:+.0f}j (186 pF)")
