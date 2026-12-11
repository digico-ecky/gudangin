import { useEffect, useRef } from 'react';
import JsBarcode from 'jsbarcode';

interface Barcode1DProps {
  value: string;
  height?: number;
  width?: number;
  fontSize?: number;
  displayValue?: boolean;
  className?: string;
}

export function Barcode1D({
  value,
  height = 44,
  width = 1.6,
  fontSize = 11,
  displayValue = true,
  className = '',
}: Barcode1DProps) {
  const svgRef = useRef<SVGSVGElement | null>(null);

  useEffect(() => {
    if (!svgRef.current || !value) return;
    try {
      JsBarcode(svgRef.current, value, {
        format: 'CODE128',
        lineColor: '#0f172a',
        background: 'transparent',
        width,
        height,
        displayValue,
        font: '"JetBrains Mono", monospace',
        fontSize,
        margin: 2,
      });
    } catch {
      // Fallback safely if invalid value entered temporarily
    }
  }, [value, height, width, fontSize, displayValue]);

  return <svg ref={svgRef} className={className} aria-label={`Barcode ${value}`} />;
}
