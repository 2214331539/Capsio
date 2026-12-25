import { Box, Cpu, Globe, Layers, Moon, Route, Server } from 'lucide-react';

interface Props {
  serviceId?: string;
  size?: number;
  className?: string;
}

/** Minimalist monochrome provider glyphs for the Orca-style model selector rail and composer trigger. */
export function ProviderIcon({ serviceId, size = 15, className }: Props) {
  const common = {
    width: size,
    height: size,
    viewBox: '0 0 20 20',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.6,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    className,
    'aria-hidden': true as const,
  };

  switch (serviceId) {
    case 'capsio':
      return (
        <svg {...common}>
          <path d="M10 2.5L16.5 6.2V13.8L10 17.5L3.5 13.8V6.2L10 2.5Z" />
          <path d="M10 10L16.5 6.2M10 10L3.5 6.2M10 10V17.5" opacity="0.65" />
          <circle cx="10" cy="6.2" r="1.4" fill="currentColor" stroke="none" />
        </svg>
      );
    case 'openai':
    case 'chatgpt':
      return (
        <svg {...common}>
          <circle cx="10" cy="10" r="6.8" />
          <path d="M10 3.2V10L15.8 13.4M10 10L4.2 13.4" opacity="0.72" />
          <circle cx="10" cy="10" r="2.2" fill="currentColor" stroke="none" />
        </svg>
      );
    case 'anthropic':
      return (
        <svg {...common}>
          <path d="M10 2.8V17.2M3.8 6.4L16.2 13.6M16.2 6.4L3.8 13.6" />
        </svg>
      );
    case 'gemini':
      return (
        <svg {...common}>
          <path
            d="M10 2.4C10.9 6.6 13.4 9.1 17.6 10C13.4 10.9 10.9 13.4 10 17.6C9.1 13.4 6.6 10.9 2.4 10C6.6 9.1 9.1 6.6 10 2.4Z"
            fill="currentColor"
            fillOpacity="0.14"
          />
        </svg>
      );
    case 'deepseek':
      return (
        <svg {...common}>
          <path d="M3.2 11.5C5.2 7.2 8.8 5.2 13.6 6.2C15.5 6.6 16.8 7.8 16.8 9.8C16.8 12.6 14 14.5 10.2 14.5C7 14.5 4.8 13.3 3.2 11.5Z" />
          <circle cx="12.5" cy="9.4" r="1" fill="currentColor" stroke="none" />
        </svg>
      );
    case 'qwen':
      return (
        <svg {...common}>
          <circle cx="9.6" cy="9.6" r="5.6" />
          <path d="M13.5 13.5L16.8 16.8" />
        </svg>
      );
    case 'moonshot':
      return <Moon size={size} strokeWidth={1.7} className={className} aria-hidden="true" />;
    case 'doubao':
      return <Box size={size} strokeWidth={1.7} className={className} aria-hidden="true" />;
    case 'zhipu':
      return (
        <svg {...common}>
          <path d="M5 5.2H15L5 14.8H15" />
        </svg>
      );
    case 'siliconflow':
      return <Layers size={size} strokeWidth={1.7} className={className} aria-hidden="true" />;
    case 'openrouter':
      return <Route size={size} strokeWidth={1.7} className={className} aria-hidden="true" />;
    case 'ollama':
      return <Cpu size={size} strokeWidth={1.7} className={className} aria-hidden="true" />;
    case 'custom':
      return <Server size={size} strokeWidth={1.7} className={className} aria-hidden="true" />;
    default:
      return <Globe size={size} strokeWidth={1.7} className={className} aria-hidden="true" />;
  }
}
