import { useId } from 'react';

function Leaf({ at }: { at: string }) {
  const id = useId();
  const outline = 'M0 0 C-19-36 -34-79 21-132 C13-86 52-39 0 0Z';
  return (
    <g transform={at}>
      <clipPath id={id}>
        <path d={outline} />
      </clipPath>
      <path d={outline} fill="currentColor" fillOpacity=".92" />
      <g clipPath={'url(#' + id + ')'} fill="none" stroke="var(--bg)" strokeWidth="1" opacity=".64">
        <path d="M-1 2Q14-41 5-68Q2-102 21-131" />
        {Array.from({ length: 9 }, (_, i) => {
          const y = -8 - 11 * i;
          const x = 1 + Math.sin(i * 0.6) * 3 + i * 0.86;
          const r = 9 + Math.sin(i * 0.41) * 11;
          return (
            <path
              key={i}
              d={`M${x} ${y} q${r} -14 ${r} -23 M${x} ${y - 3} q${-r} -18 ${-r - 2} -27`}
              opacity=".57"
            />
          );
        })}
      </g>
    </g>
  );
}
function Poppy({ at, fill }: { at: string; fill: string }) {
  return (
    <g transform={at}>
      {[5, 74, 134, 198, 247, 303].map((angle, i) => (
        <g
          key={angle}
          transform={`rotate(${angle}) scale(${i % 2 ? 0.76 : 0.96},${i === 4 ? 0.74 : i % 2 ? 0.93 : 1})`}
        >
          <path
            fill={fill}
            stroke="var(--flower-edge)"
            strokeWidth=".7"
            d="M-3 7C-17-14-52-31-55-70Q-57-89-42-84Q-40-98-27-96C-23-103-13-98-9-100Q-1-106 10-99C22-104 35-89 33-82C50-84 56-69 49-57C52-26 14 2-3 7Z"
          />
          {Array.from({ length: 23 }, (_, j) => {
            const x = 4 * (j - 11);
            const y = -98 + Math.pow(x / 7, 2) + Math.sin(12 * j) * 5;
            return (
              <path
                key={j}
                d={`M${x * 0.08} -6Q${x * 0.75 + 8} ${y * 0.42} ${x} ${y}`}
                stroke={j % 3 ? '#ffd7a7' : 'var(--flower-edge)'}
                strokeWidth={j % 4 ? 0.68 : 1.4}
                opacity={j % 3 ? 0.5 : 0.29}
                fill="none"
              />
            );
          })}
        </g>
      ))}
      <circle r="19" fill="#603524" />
      {Array.from({ length: 49 }, (_, n) => (
        <g key={n} transform={`rotate(${(n * 360) / 49}) translate(0 ${3 * Math.sin(n * 18)})`}>
          <path stroke="#573722" strokeWidth="1.2" d="M0-10Q2-18 0-25" />
          <ellipse cy="-23" rx="1.4" ry="3.6" fill={n % 2 ? '#382c19' : '#f7bc63'} />
        </g>
      ))}
      <circle r="12" fill="#d2974c" />
      <circle r="8" stroke="#5d4229" strokeWidth="5" strokeDasharray="1 2.5" fill="none" />
    </g>
  );
}
export function Herbarium() {
  const root = useId();
  const petal = 'url(#' + root + '-petal)';
  return (
    <svg className="herbarium" viewBox="0 0 680 590" aria-hidden="true" fill="none">
      <defs>
        <radialGradient id={root + '-petal'} cx=".5" cy=".97" r=".96">
          <stop stopColor="#a0432d" />
          <stop offset=".45" stopColor="#d86748" />
          <stop offset=".76" stopColor="#ea9266" />
          <stop offset="1" stopColor="#f1b08a" />
        </radialGradient>
      </defs>
      <circle cx="334" cy="298" r="253" fill="var(--petal-wash)" />
      <circle
        cx="334"
        cy="298"
        r="266"
        stroke="var(--accent-amber)"
        strokeOpacity=".4"
        strokeWidth=".8"
      />
      <g className="plant-back">
        <path
          d="M300 532Q81 449 126 274M165 432Q72 400 47 347M176 439Q151 412 167 376M135 377Q93 354 70 296M418 516Q558 297 527 137M503 307Q579 286 596 207M489 386Q593 348 581 283"
          stroke="currentColor"
          strokeWidth="2"
        />
        <Leaf at="translate(127 357) rotate(-27) scale(.78)" />
        <Leaf at="translate(170 433) rotate(-2) scale(.68)" />
        <Leaf at="translate(147 427) rotate(-67) scale(.95)" />
        <Leaf at="translate(214 469) rotate(-91) scale(1.04)" />
        <Leaf at="translate(71 299) rotate(-32) scale(.57)" />
        <Leaf at="translate(528 212) rotate(17) scale(.99)" />
        <Leaf at="translate(518 190) rotate(-23) scale(-.74,.72)" />
        <Leaf at="translate(525 164) rotate(-8) scale(.91)" />
        <Leaf at="translate(512 289) rotate(54) scale(.97)" />
        <Leaf at="translate(573 254) rotate(29) scale(.86)" />
        <Leaf at="translate(500 364) rotate(49) scale(1.08)" />
        <Leaf at="translate(574 325) rotate(61) scale(.69)" />
      </g>
      <path
        d="M242 520Q98 370 137 177M114 311Q105 241 67 211M450 509Q552 484 578 403M507 474Q574 498 626 473"
        stroke="var(--leaf-ink)"
        strokeWidth="2"
      />
      <g className="plant-front">
        <Leaf at="translate(223 516) rotate(-55) scale(1.02)" />
        <Leaf at="translate(193 491) rotate(-116) scale(.94)" />
        <Leaf at="translate(448 512) rotate(92) scale(.88)" />
        <Leaf at="translate(527 481) rotate(78) scale(.81)" />
        <Leaf at="translate(489 489) rotate(13) scale(.89)" />
        <Leaf at="translate(518 504) rotate(112) scale(.93)" />
        <Leaf at="translate(565 477) rotate(49) scale(.78)" />
      </g>
      <Poppy at="translate(143 187) rotate(-23) scale(.87 .76)" fill={petal} />
      <Poppy at="translate(67 222) rotate(-63) scale(.32 .28)" fill={petal} />
      <Poppy at="translate(565 395) rotate(24) scale(.77 .69)" fill={petal} />
      <Poppy at="translate(625 465) rotate(68) scale(.43 .38)" fill={petal} />
    </svg>
  );
}
