/**
 * Showcase grid component for displaying feature highlights.
 * Features:
 * - Image grid layout
 * - Feature descriptions
 * - Icon integration
 *
 * 
 */

'use client';

import type { ReactNode } from 'react';
import Image from 'next/image';

import {
  Code2,
  GitPullRequestCreateArrow,
  LayoutTemplate,
  NotebookPen,
  Terminal,
  Video,
} from 'lucide-react';

interface ShowcaseImage {
  src: string;
  alt: string;
  title: string;
  description: string;
  icon: ReactNode;
}

const showcaseImages: ShowcaseImage[] = [
  {
    src: '/images/showcase/collaborate.png',
    alt: 'Real-time collaboration',
    title: 'Real-time Collaboration',
    description:
      'Code together in real-time with cursor sharing, highlighting, and follow mode',
    icon: <Code2 className="size-4" />,
  },
  {
    src: '/images/showcase/terminal.png',
    alt: 'Shared terminal',
    title: 'Shared Terminal',
    description:
      'Execute code and see results together with over 80 supported languages',
    icon: <Terminal className="size-4" />,
  },

  {
    src: '/images/showcase/github.png',
    alt: 'GitHub integrated',
    title: 'GitHub Integrated',
    description: 'Save your work and open files from your repositories',
    icon: <GitPullRequestCreateArrow className="size-4" />,
  },
  {
    src: '/images/showcase/notepad.png',
    alt: 'Shared notepad',
    title: 'Shared Notepad',
    description:
      'Take notes together in real-time with rich text and markdown support',
    icon: <NotebookPen className="size-4" />,
  },
 
];

const ShowcaseCard = ({ image }: { image: ShowcaseImage }) => (
  <div
    className="group relative min-h-[300px] w-full overflow-hidden rounded-2xl
      transition-all duration-300 hover:-translate-y-1"
    style={{
      background: 'var(--vessel-raised)',
      border: '1px solid rgba(255,255,255,0.07)',
      boxShadow: '0 4px 24px rgba(0,0,0,0.3)',
    }}
    onMouseEnter={(e) => {
      const el = e.currentTarget as HTMLDivElement;
      el.style.borderColor = 'rgba(0,229,255,0.2)';
      el.style.boxShadow = '0 8px 32px rgba(0,0,0,0.4), 0 0 0 1px rgba(0,229,255,0.1)';
    }}
    onMouseLeave={(e) => {
      const el = e.currentTarget as HTMLDivElement;
      el.style.borderColor = 'rgba(255,255,255,0.07)';
      el.style.boxShadow = '0 4px 24px rgba(0,0,0,0.3)';
    }}
  >
    <div className="relative aspect-video w-full">
      <Image
        src={image.src}
        alt={image.alt}
        fill
        priority
        sizes="(min-width: 1189px) 33vw, (min-width: 560px) 50vw, 100vw"
        className="rounded-t-2xl object-cover transition-transform duration-300 group-hover:scale-[1.02]"
      />
    </div>
    <div className="min-h-28 p-4">
      <div className="mb-2 flex items-center gap-2">
        <span
          className="rounded-full p-1.5 text-vessel-accent"
          style={{ background: 'rgba(0,229,255,0.1)' }}
        >
          {image.icon}
        </span>
        <h1
          className="text-base font-semibold tracking-tight text-vessel-text"
          style={{ fontFamily: 'var(--font-syne)' }}
        >
          {image.title}
        </h1>
      </div>
      <p
        className="text-sm text-vessel-muted"
        style={{ fontFamily: 'var(--font-dm-sans)' }}
      >
        {image.description}
      </p>
    </div>
  </div>
);

const ShowcaseGrid = () => (
  <div className="grid w-full auto-rows-max gap-6">
    {/* Mobile: Single column */}
    <div className="grid grid-cols-1 gap-6 p-4 min-[560px]:hidden">
      {showcaseImages.map((image) => (
        <ShowcaseCard key={image.title} image={image} />
      ))}
    </div>

    {/* Tablet: Two columns with stagger */}
    <div className="hidden grid-cols-2 gap-6 p-8 min-[560px]:grid min-[1189px]:hidden">
      <div className="space-y-6">
        {showcaseImages.slice(0, 3).map((image) => (
          <ShowcaseCard key={image.title} image={image} />
        ))}
      </div>
      <div className="mt-12 space-y-6">
        {showcaseImages.slice(3, 6).map((image) => (
          <ShowcaseCard key={image.title} image={image} />
        ))}
      </div>
    </div>

    {/* Desktop: Three columns with stagger */}
    <div className="hidden grid-cols-3 gap-6 min-[1189px]:grid">
      <div className="space-y-6">
        {showcaseImages.slice(0, 2).map((image) => (
          <ShowcaseCard key={image.title} image={image} />
        ))}
      </div>
      <div className="mt-12 space-y-6">
        {showcaseImages.slice(2, 4).map((image) => (
          <ShowcaseCard key={image.title} image={image} />
        ))}
      </div>
      <div className="mt-24 space-y-6">
        {showcaseImages.slice(4, 6).map((image) => (
          <ShowcaseCard key={image.title} image={image} />
        ))}
      </div>
    </div>
  </div>
);

export { ShowcaseGrid };
