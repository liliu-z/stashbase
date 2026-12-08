/** Subtle monochrome background doodles behind the Welcome surface. */
import { useId } from 'react';

export function WelcomeDoodles() {
  const patternId = useId();
  return (
    <svg
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 size-full text-muted-foreground opacity-[0.06] select-none"
      fill="none"
      preserveAspectRatio="xMidYMid slice"
      viewBox="0 0 1280 960"
    >
      <defs>
        <pattern height="32" id={patternId} patternUnits="userSpaceOnUse" width="32">
          <circle cx="1" cy="1" fill="currentColor" opacity="0.5" r="1" />
        </pattern>
      </defs>
      <rect fill={`url(#${patternId})`} height="960" width="1280" />

      {/* Top-left: isometric cube + dashed connector + brackets */}
      <g stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.2">
        <path d="M92 142L122 125L152 142V176L122 193L92 176V142Z" />
        <path d="M92 142L122 159L152 142M122 159V193" />
        <path d="M164 152C198 148 214 118 248 122" strokeDasharray="4 4" />
        <circle cx="254" cy="123" fill="currentColor" r="2.5" stroke="none" />
        <path d="M74 248C64 248 64 258 64 264C64 270 58 273 54 273C58 273 64 276 64 282C64 288 64 298 74 298" />
        <path d="M94 248C104 248 104 258 104 264C104 270 110 273 114 273C110 273 104 276 104 282C104 288 104 298 94 298" />
        <path d="M138 265H170M138 279H158" strokeDasharray="3 3" />
      </g>

      {/* Top-right: folder wireframe + linked nodes */}
      <g stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.2">
        <path d="M1086 132H1118L1128 142H1174C1178 142 1182 146 1182 150V192C1182 196 1178 200 1174 200H1086C1082 200 1078 196 1078 192V140C1078 136 1082 132 1086 132Z" />
        <path d="M1098 166H1162M1098 178H1142" strokeDasharray="3 3" />
        <circle cx="1018" cy="176" r="6" />
        <circle cx="1048" cy="212" r="4" />
        <path d="M1023 181L1044 208" strokeDasharray="3 3" />
        <path d="M1196 248V264M1188 256H1204" />
        <path d="M1134 286L1142 278L1150 286L1142 294Z" />
      </g>

      {/* Bottom-left: note frame + wave */}
      <g stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.2">
        <rect height="58" rx="6" width="84" x="64" y="640" />
        <path d="M64 656H148" />
        <path d="M78 672L86 678L78 684M94 684H112" />
        <path d="M84 748C96 736 112 760 124 748C136 736 152 760 164 748" strokeDasharray="4 4" />
        <path d="M112 560V572M106 566H118" />
      </g>

      {/* Bottom-right: context nodes + dashed note */}
      <g stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.2">
        <circle cx="1152" cy="656" r="5" />
        <circle cx="1152" cy="716" r="5" />
        <circle cx="1192" cy="686" r="5" />
        <path d="M1152 661V711" />
        <path d="M1152 696C1152 686 1172 686 1187 686" strokeDasharray="3 3" />
        <rect height="44" rx="6" strokeDasharray="4 4" width="64" x="1084" y="756" />
        <path d="M1098 772H1134M1098 784H1122" />
        <path d="M1214 584V596M1208 590H1220" />
      </g>
    </svg>
  );
}
