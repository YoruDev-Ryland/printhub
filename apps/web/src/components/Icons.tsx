import type { SVGProps } from 'react';

type IconProps = SVGProps<SVGSVGElement> & { size?: number };

function Svg({ size = 16, children, ...rest }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      {...rest}
    >
      {children}
    </svg>
  );
}

export const SearchIcon = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="7" cy="7" r="4.25" />
    <path d="m10.25 10.25 3 3" />
  </Svg>
);

export const UploadIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M8 10.5V2.75M5 5.5l3-3 3 3" />
    <path d="M2.75 10v2.25c0 .55.45 1 1 1h8.5c.55 0 1-.45 1-1V10" />
  </Svg>
);

export const ChevronDownIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="m4.5 6.25 3.5 3.5 3.5-3.5" />
  </Svg>
);

export const CheckIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="m3.5 8.5 3 3 6-6.5" />
  </Svg>
);

export const PeopleIcon = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="6" cy="5.5" r="2.25" />
    <path d="M2 13c.4-2.1 2-3.25 4-3.25s3.6 1.15 4 3.25" />
    <path d="M10.5 3.6a2.25 2.25 0 0 1 0 3.8M12 9.9c1 .5 1.75 1.5 2 3.1" />
  </Svg>
);

export const LogOutIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M6.5 13.25h-2.75c-.55 0-1-.45-1-1v-8.5c0-.55.45-1 1-1H6.5" />
    <path d="M10.5 11 13.5 8l-3-3M13.25 8H6.5" />
  </Svg>
);

export const AlertIcon = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="8" cy="8" r="5.75" />
    <path d="M8 5v3.25" />
    <path d="M8 10.9v.1" strokeWidth={2} />
  </Svg>
);

export const InfoIcon = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="8" cy="8" r="5.75" />
    <path d="M8 11V8" />
    <path d="M8 5.1v-.1" strokeWidth={2} />
  </Svg>
);

export const ArrowLeftIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M12.5 8h-9M7 4.5 3.5 8 7 11.5" />
  </Svg>
);

export const MoreIcon = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="3.5" cy="8" r=".6" strokeWidth={1.6} />
    <circle cx="8" cy="8" r=".6" strokeWidth={1.6} />
    <circle cx="12.5" cy="8" r=".6" strokeWidth={1.6} />
  </Svg>
);

export const CameraOffIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M10.5 6.5 13.75 4.75v6.5L10.5 9.5" />
    <path d="M7.5 4.25H9.5c.55 0 1 .45 1 1v5.5c0 .2-.06.39-.16.55M7 11.75H3.25c-.55 0-1-.45-1-1v-5.5c0-.55.45-1 1-1" />
    <path d="m2 2 12 12" />
  </Svg>
);

export const CopyIcon = (p: IconProps) => (
  <Svg {...p}>
    <rect x="5.25" y="5.25" width="8" height="8" rx="1.25" />
    <path d="M10.75 5.25v-1.5c0-.55-.45-1-1-1h-6c-.55 0-1 .45-1 1v6c0 .55.45 1 1 1h1.5" />
  </Svg>
);

export const StopIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M5.6 2.25h4.8l3.35 3.35v4.8l-3.35 3.35H5.6L2.25 10.4V5.6z" />
    <path d="M6 6l4 4M10 6l-4 4" />
  </Svg>
);

export const KeyIcon = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="5.5" cy="10.5" r="2.75" />
    <path d="m7.5 8.5 5.75-5.75M11.25 4.75l1.5 1.5M9.75 6.25l1.25 1.25" />
  </Svg>
);

/** Two sliders: settings. */
export const SettingsIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M2.75 5h6M12.25 5h1M2.75 11h1M7.25 11h6" />
    <circle cx="10.5" cy="5" r="1.75" />
    <circle cx="5.5" cy="11" r="1.75" />
  </Svg>
);

/** A bell: notifications. */
export const BellIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M3.75 11.25V7a4.25 4.25 0 0 1 8.5 0v4.25l1 1.25H2.75z" />
    <path d="M6.5 14h3" />
  </Svg>
);
