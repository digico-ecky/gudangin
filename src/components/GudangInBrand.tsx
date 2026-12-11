interface GudangInBrandProps {
  theme?: 'light' | 'dark';
  size?: 'sm' | 'md' | 'lg';
  showTagline?: boolean;
  showMark?: boolean;
  subtitleOverride?: string;
}

export function GudangInBrand({
  theme = 'light',
  size = 'md',
  showTagline = true,
  showMark = true,
  subtitleOverride,
}: GudangInBrandProps) {
  const isDark = theme === 'dark';

  const markBoxClass =
    size === 'lg'
      ? 'w-11 h-11 rounded-xl'
      : size === 'sm'
        ? 'w-8 h-8 rounded-lg'
        : 'w-9 h-9 rounded-lg';

  const wordClass =
    size === 'lg'
      ? 'text-2xl sm:text-[26px]'
      : size === 'sm'
        ? 'text-lg'
        : 'text-xl';

  const badgePadClass =
    size === 'lg'
      ? 'px-1.5 py-0.5 text-[0.92em]'
      : size === 'sm'
        ? 'px-1.5 py-0.5 text-[0.9em]'
        : 'px-1.5 py-0.5 text-[0.92em]';

  const taglineClass =
    size === 'lg'
      ? 'text-xs mt-1'
      : size === 'sm'
        ? 'text-[11px] mt-0.5'
        : 'text-[11px] mt-0.5';

  return (
    <div className="inline-flex items-center gap-2.5 min-w-0">
      {showMark && (
        <div
          className={`${markBoxClass} bg-[#0B1528] border border-slate-800 flex items-center justify-center shrink-0 shadow-xs`}
          aria-hidden="true"
        >
          <svg
            viewBox="0 0 32 32"
            fill="none"
            className={size === 'lg' ? 'w-7 h-7' : size === 'sm' ? 'w-5 h-5' : 'w-6 h-6'}
          >
            {/* Scanner corner brackets */}
            <path
              d="M5 10V6.5C5 5.67 5.67 5 6.5 5H10M22 5H25.5C26.33 5 27 5.67 27 6.5V10M27 22V25.5C27 26.33 26.33 27 25.5 27H22M10 27H6.5C5.67 27 5 26.33 5 25.5V22"
              stroke="#F97316"
              strokeWidth="2"
              strokeLinecap="round"
            />
            {/* Isometric package box */}
            <path
              d="M16 8.5L22.5 12V19.5L16 23L9.5 19.5V12L16 8.5Z"
              fill="#F97316"
            />
            <path
              d="M16 8.5L22.5 12L16 15.5L9.5 12L16 8.5Z"
              fill="#FB923C"
            />
            <path
              d="M13 10.2L19.5 13.7"
              stroke="#0B1528"
              strokeWidth="1.4"
              strokeLinecap="round"
            />
            {/* Mini barcode accent */}
            <path
              d="M17.5 17.2V20.2M19.3 16.5V19.6M21 15.8V18.9"
              stroke="#FFFFFF"
              strokeWidth="1.3"
              strokeLinecap="round"
            />
          </svg>
        </div>
      )}

      <div className="min-w-0 leading-none">
        <div className={`font-brand font-extrabold tracking-tight flex items-center ${wordClass}`}>
          <span className={isDark ? 'text-white' : 'text-slate-900'}>Gudang</span>
          <span
            className={`ml-0.5 inline-flex items-center rounded-md font-extrabold text-[#F97316] ${badgePadClass} ${
              isDark
                ? 'bg-[#F97316]/15 border border-[#F97316]/35'
                : 'bg-orange-50 border border-orange-200/80'
            }`}
          >
            In
          </span>
        </div>
        {showTagline && (
          <p
            className={`${taglineClass} font-medium truncate ${
              isDark ? 'text-slate-300' : 'text-slate-500'
            }`}
          >
            {subtitleOverride || 'Urusan Stok & Packing Tinggal GudangIn aja'}
          </p>
        )}
      </div>
    </div>
  );
}
