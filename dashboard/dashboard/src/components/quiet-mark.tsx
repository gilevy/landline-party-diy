import { useEffect, useState } from "react";

/** Quiet Bill phone mark and the small handset on a phone tile. Decorative. */

/** Names whose phone-added ticker has already played in this page session. A later visit does not play it again. */
const playedTickers = new Set<string>();

export function forgetAddedTickersForTest(): void {
  if (import.meta.env.VITEST) playedTickers.clear();
}

export function PhoneMark({ size = 44 }: { size?: number }) {
  const height = Math.round(size * 0.78);
  return (
    <svg width={size} height={height} viewBox="0 0 66 52" aria-hidden="true">
      <rect x="55" y="1" width="3.2" height="8" rx="1.6" fill="#FFC53D" transform="rotate(32 56.6 5)" />
      <rect x="59" y="11" width="3" height="7" rx="1.5" fill="#1FB5A5" transform="rotate(72 60.5 14.5)" />
      <circle cx="49" cy="2.5" r="2" fill="#E1302A" />
      <rect x="2" y="2" width="3" height="7" rx="1.5" fill="#1FB5A5" transform="rotate(-35 3.5 5.5)" />
      <circle cx="10" cy="1.8" r="1.6" fill="#FFC53D" />
      <path d="M6 15c0-7 10-11 24-11s24 4 24 11v3a3 3 0 0 1-3 3h-7a3 3 0 0 1-3-3v-2H19v2a3 3 0 0 1-3 3H9a3 3 0 0 1-3-3z" fill="#E1302A" />
      <path d="M17 23h26l9 22a3 3 0 0 1-2.8 4H10.8A3 3 0 0 1 8 45z" fill="#E1302A" />
      <circle cx="30" cy="36" r="10" fill="#FFF6E9" />
      <circle cx="30" cy="36" r="2.6" fill="#E1302A" />
    </svg>
  );
}

export function BrandLockup() {
  return (
    <span className="qb-logo">
      <PhoneMark />
      <span className="qb-wm">LandlineParty</span>
      <span className="qb-diy">DIY</span>
    </span>
  );
}

export function HandsetArt({ ringing }: { ringing: boolean }) {
  return (
    <span className={ringing ? "qb-art qb-ringing" : "qb-art"}>
      <svg viewBox="0 0 120 90" aria-hidden="true">
        <path className="qb-hs" d="M22 30C22 18 40 14 60 14S98 18 98 30V34Q98 38 94 38H82Q78 38 78 34V30H42V34Q42 38 38 38H26Q22 38 22 34Z" fill="#F2614E" stroke="#2E211C" strokeWidth="2" />
        <path d="M34 42H86Q90 42 91 46L100 76Q101 80 97 80H23Q19 80 20 76L29 46Q30 42 34 42Z" fill="#F2614E" stroke="#2E211C" strokeWidth="2" />
        <circle cx="60" cy="61" r="13" fill="#FFFBF2" stroke="#2E211C" strokeWidth="2" />
        <circle cx="60" cy="61" r="3" fill="#F2614E" />
      </svg>
      <svg className="qb-waves" viewBox="0 0 120 90" aria-hidden="true">
        <path className="r1" d="M110 30q7 15 0 30" />
        <path className="r2" d="M116 22q12 23 0 46" />
        <path className="r3" d="M122 14q17 31 0 62" />
        <path className="l1" d="M10 30q-7 15 0 30" />
        <path className="l2" d="M4 22q-12 23 0 46" />
        <path className="l3" d="M-2 14q-17 31 0 62" />
      </svg>
    </span>
  );
}

/** Burst when a phone is added. Hidden under reduced motion. No secrets in the pieces. */
export function Confetti() {
  const pieces = [
    ["-70px", "-90px", "40deg", "#EF7A62"],
    ["80px", "-70px", "-30deg", "#FBE08A"],
    ["-40px", "-120px", "80deg", "#A9DFC9"],
    ["110px", "-40px", "10deg", "#F7B7AE"],
    ["-110px", "-30px", "-50deg", "#FFD966"],
    ["20px", "-130px", "120deg", "#1FB5A5"],
    ["60px", "-100px", "-80deg", "#EF7A62"],
    ["-20px", "-60px", "20deg", "#FBE08A"],
  ];
  return (
    <div className="qb-confetti" aria-hidden="true">
      {pieces.map(([dx, dy, r, color], index) => (
        <i
          key={index}
          style={{
            ["--dx" as string]: dx,
            ["--dy" as string]: dy,
            ["--r" as string]: r,
            ["--k" as string]: String(index),
            background: color,
          }}
        />
      ))}
    </div>
  );
}

/** Plays once, then the animation hides it. A later visit in this page does not play it again. Reduced motion hides it immediately. */
export function AddedTicker({ name, kitId, line }: { name: string; kitId?: string; line?: string }) {
  const key = kitId && kitId.length > 0 ? kitId : name;
  const text = line ?? `★ ${name} added ★ Pair it to bring it online ★`;
  const [show] = useState(() => !playedTickers.has(key));
  useEffect(() => {
    if (show) playedTickers.add(key);
  }, [key, show]);
  if (!show) return null;
  return (
    <div className="qb-ticker" aria-hidden="true">
      <div className="qb-track">
        <span>{text}</span>
        <span aria-hidden="true">{text}</span>
      </div>
    </div>
  );
}

export function Curtain() {
  return (
    <div className="qb-curtain" aria-hidden="true">
      <i />
      <i />
    </div>
  );
}
