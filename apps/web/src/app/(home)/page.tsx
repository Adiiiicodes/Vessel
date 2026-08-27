/**
 * CodeX Landing Page
 * A modern, Apple-inspired landing page with:
 * - Hero Section
 * - Problem Section
 * - Transformation Section
 * - Social Proof
 * - Features Section
 * - Pricing Section
 * - Testimonials
 * - FAQ Section
 * - Final CTA
 * - Footer
 */

'use client';

import { useState } from 'react';
import Image from 'next/image';
import Link from 'next/link';
import {
  ArrowRight,
  Check,
  ChevronDown,
  Code2,
  Container,
  GitBranch,
  Lock,
  MessageSquare,
  Play,
  Shield,
  Sparkles,
  Terminal,
  Users,
  Zap,
} from 'lucide-react';

import { AnimatedGridBackground } from '@/components/animated-grid-bg';
import { Button } from '@/components/ui/button';

// ============================================================================
// HERO SECTION
// ============================================================================
const HeroSection = () => (
  <section className="relative min-h-screen flex items-center justify-center overflow-hidden">
    {/* Background Elements */}
    <div className="absolute inset-0 -z-10">
      <AnimatedGridBackground />
    </div>
    <div
      aria-hidden="true"
      className="absolute inset-0 -z-10"
      style={{
        background:
          'radial-gradient(ellipse 80% 50% at 50% 0%, rgba(0,229,255,0.12) 0%, transparent 60%)',
      }}
    />

    <div className="relative mx-auto max-w-7xl px-6 py-24 sm:py-32 lg:px-8">
      <div className="text-center">
        {/* Badge */}
        <div className="mb-8 inline-flex items-center gap-2 rounded-full border border-white/10 bg-white/5 px-4 py-2 backdrop-blur-sm">
          <Sparkles className="h-4 w-4 text-[#00e5ff]" />
          <span className="text-sm text-[#7d8590]" style={{ fontFamily: 'var(--font-dm-sans)' }}>
            Now with AI-powered code assistance
          </span>
        </div>

        {/* Main Headline */}
        <h1
          className="mx-auto max-w-4xl text-5xl font-bold tracking-tight text-[#e6edf3] sm:text-7xl lg:text-8xl"
          style={{ fontFamily: 'var(--font-syne)' }}
        >
          Code together.
          <br />
          <span className="text-[#00e5ff] drop-shadow-[0_0_30px_rgba(0,229,255,0.4)]">
            Ship faster.
          </span>
        </h1>

        {/* Subheadline */}
        <p
          className="mx-auto mt-8 max-w-2xl text-lg text-[#7d8590] sm:text-xl lg:text-2xl"
          style={{ fontFamily: 'var(--font-dm-sans)' }}
        >
          The real-time collaborative coding platform that gives your team isolated environments, 
          instant code execution, and seamless pair programming — all in the browser.
        </p>

        {/* CTA Buttons */}
        <div className="mt-12 flex flex-col items-center justify-center gap-4 sm:flex-row">
          <Button
            asChild
            size="lg"
            className="group h-14 px-8 text-base font-bold transition-all duration-300 hover:-translate-y-1"
            style={{
              background: '#00e5ff',
              color: '#090c10',
              fontFamily: 'var(--font-syne)',
              boxShadow: '0 0 40px rgba(0,229,255,0.3)',
            }}
          >
            <Link href="/register" className="flex items-center gap-2">
              Start Coding Free
              <ArrowRight className="h-5 w-5 transition-transform group-hover:translate-x-1" />
            </Link>
          </Button>
          <Button
            asChild
            size="lg"
            className="h-14 px-8 text-base font-semibold transition-all duration-300 hover:-translate-y-1"
            style={{
              background: 'transparent',
              color: '#e6edf3',
              border: '1px solid rgba(255,255,255,0.15)',
              fontFamily: 'var(--font-syne)',
            }}
          >
            <Link href="#features" className="flex items-center gap-2">
              <Play className="h-4 w-4" />
              See How It Works
            </Link>
          </Button>
        </div>

       
      </div>
    </div>

    {/* Scroll Indicator */}
    <div className="absolute bottom-8 left-1/2 -translate-x-1/2 animate-bounce">
      <ChevronDown className="h-6 w-6 text-[#7d8590]" />
    </div>
  </section>
);

// ============================================================================
// PROBLEM SECTION
// ============================================================================
const problemPoints = [
  {
    icon: <Code2 className="h-6 w-6" />,
    title: 'Tool Fragmentation',
    description: 'Switching between editors, terminals, chat apps, and version control wastes hours every week.',
  },
  {
    icon: <Container className="h-6 w-6" />,
    title: 'Environment Conflicts',
    description: '"It works on my machine" — dependency mismatches and setup issues kill productivity.',
  },
  {
    icon: <Users className="h-6 w-6" />,
    title: 'Collaboration Friction',
    description: 'Screen sharing is laggy. Code reviews are async. Pair programming requires complex setup.',
  },
  {
    icon: <Lock className="h-6 w-6" />,
    title: 'Security Concerns',
    description: 'Running untrusted code locally is risky. Sharing access to dev machines is worse.',
  },
];

const ProblemSection = () => (
  <section className="relative py-24 sm:py-32">
    <div className="mx-auto max-w-7xl px-6 lg:px-8">
      {/* Section Header */}
      <div className="mx-auto max-w-2xl text-center">
        <p
          className="text-sm font-semibold uppercase tracking-widest text-[#00e5ff]"
          style={{ fontFamily: 'var(--font-dm-mono)' }}
        >
          The Problem
        </p>
        <h2
          className="mt-4 text-3xl font-bold tracking-tight text-[#e6edf3] sm:text-5xl"
          style={{ fontFamily: 'var(--font-syne)' }}
        >
          Modern development is broken
        </h2>
        <p
          className="mt-6 text-lg text-[#7d8590]"
          style={{ fontFamily: 'var(--font-dm-sans)' }}
        >
          Distributed teams face constant friction. Tools don&apos;t integrate. 
          Environments don&apos;t match. Collaboration feels like an afterthought.
        </p>
      </div>

      {/* Problem Cards */}
      <div className="mx-auto mt-16 grid max-w-5xl grid-cols-1 gap-6 sm:grid-cols-2">
        {problemPoints.map((problem) => (
          <div
            key={problem.title}
            className="group relative rounded-2xl border border-white/5 bg-gradient-to-b from-white/[0.03] to-transparent p-8 transition-all duration-300 hover:border-red-500/20 hover:bg-red-500/[0.02]"
          >
            <div className="mb-4 inline-flex rounded-xl bg-red-500/10 p-3 text-red-400">
              {problem.icon}
            </div>
            <h3
              className="text-xl font-semibold text-[#e6edf3]"
              style={{ fontFamily: 'var(--font-syne)' }}
            >
              {problem.title}
            </h3>
            <p
              className="mt-3 text-[#7d8590]"
              style={{ fontFamily: 'var(--font-dm-sans)' }}
            >
              {problem.description}
            </p>
          </div>
        ))}
      </div>
    </div>
  </section>
);

// ============================================================================
// TRANSFORMATION SECTION
// ============================================================================
const TransformationSection = () => (
  <section className="relative overflow-hidden py-24 sm:py-32">
    {/* Gradient Background */}
    <div
      className="absolute inset-0 -z-10"
      style={{
        background:
          'radial-gradient(ellipse 100% 100% at 50% 100%, rgba(0,229,255,0.08) 0%, transparent 50%)',
      }}
    />

    <div className="mx-auto max-w-7xl px-6 lg:px-8">
      <div className="mx-auto max-w-3xl text-center">
        <p
          className="text-sm font-semibold uppercase tracking-widest text-[#00e5ff]"
          style={{ fontFamily: 'var(--font-dm-mono)' }}
        >
          The Transformation
        </p>
        <h2
          className="mt-4 text-3xl font-bold tracking-tight text-[#e6edf3] sm:text-5xl"
          style={{ fontFamily: 'var(--font-syne)' }}
        >
          Imagine a world where collaboration is instant
        </h2>
        <p
          className="mt-6 text-lg text-[#7d8590]"
          style={{ fontFamily: 'var(--font-dm-sans)' }}
        >
          What if your entire team could jump into the same codebase in seconds?
          With isolated containers, real-time sync, and zero setup?
        </p>
      </div>

      {/* Before/After Comparison */}
      <div className="mx-auto mt-16 grid max-w-5xl grid-cols-1 gap-8 lg:grid-cols-2">
        {/* Before */}
        <div className="rounded-2xl border border-white/5 bg-white/[0.02] p-8">
          <div className="mb-6 inline-flex items-center gap-2 rounded-full bg-red-500/10 px-3 py-1">
            <span className="h-2 w-2 rounded-full bg-red-400" />
            <span className="text-sm font-medium text-red-400" style={{ fontFamily: 'var(--font-dm-mono)' }}>
              Before CodeX
            </span>
          </div>
          <ul className="space-y-4">
            {[
              '30+ minutes to set up dev environment',
              'Constant "works on my machine" issues',
              'Screen sharing for pair programming',
              'Manual code sync and merge conflicts',
              'Security risks running external code',
            ].map((item) => (
              <li key={item} className="flex items-start gap-3 text-[#7d8590]" style={{ fontFamily: 'var(--font-dm-sans)' }}>
                <span className="mt-1 text-red-400">✕</span>
                {item}
              </li>
            ))}
          </ul>
        </div>

        {/* After */}
        <div className="rounded-2xl border border-[#00e5ff]/20 bg-[#00e5ff]/[0.02] p-8">
          <div className="mb-6 inline-flex items-center gap-2 rounded-full bg-[#00e5ff]/10 px-3 py-1">
            <span className="h-2 w-2 rounded-full bg-[#00e5ff]" />
            <span className="text-sm font-medium text-[#00e5ff]" style={{ fontFamily: 'var(--font-dm-mono)' }}>
              With CodeX
            </span>
          </div>
          <ul className="space-y-4">
            {[
              'Instant project startup with pre-warmed containers',
              'Identical environments for every team member',
              'True real-time collaboration with cursor sharing',
              'Automatic sync with file locking and presence',
              'Sandboxed execution with resource limits',
            ].map((item) => (
              <li key={item} className="flex items-start gap-3 text-[#e6edf3]" style={{ fontFamily: 'var(--font-dm-sans)' }}>
                <Check className="mt-0.5 h-5 w-5 flex-shrink-0 text-[#00e5ff]" />
                {item}
              </li>
            ))}
          </ul>
        </div>
      </div>
    </div>
  </section>
);

// ============================================================================
// SOCIAL PROOF SECTION
// ============================================================================
const stats = [
  { value: '10+', label: 'Languages Supported' },
  { value: '<200ms', label: 'Sync Latency' },
  { value: '99.9%', label: 'Uptime SLA' },
  { value: '10x', label: 'Faster Onboarding' },
];

const supportedStacks = [
  { name: 'Python', logo: 'https://cdn.jsdelivr.net/gh/devicons/devicon/icons/python/python-original.svg' },
  { name: 'Node.js', logo: 'https://cdn.jsdelivr.net/gh/devicons/devicon/icons/nodejs/nodejs-original.svg' },
  { name: 'Next.js', logo: 'https://cdn.jsdelivr.net/gh/devicons/devicon/icons/nextjs/nextjs-original.svg' },
  { name: 'React', logo: 'https://cdn.jsdelivr.net/gh/devicons/devicon/icons/react/react-original.svg' },
  { name: 'Angular', logo: 'https://cdn.jsdelivr.net/gh/devicons/devicon/icons/angularjs/angularjs-original.svg' },
  { name: 'Go', logo: 'https://cdn.jsdelivr.net/gh/devicons/devicon/icons/go/go-original.svg' },
  { name: 'Java', logo: 'https://cdn.jsdelivr.net/gh/devicons/devicon/icons/java/java-original.svg' },
  { name: 'Kotlin', logo: 'https://cdn.jsdelivr.net/gh/devicons/devicon/icons/kotlin/kotlin-original.svg' },
  { name: 'C', logo: 'https://cdn.jsdelivr.net/gh/devicons/devicon/icons/c/c-original.svg' },
  { name: 'C++', logo: 'https://cdn.jsdelivr.net/gh/devicons/devicon/icons/cplusplus/cplusplus-original.svg' },
  { name: 'C#', logo: 'https://cdn.jsdelivr.net/gh/devicons/devicon/icons/csharp/csharp-original.svg' },
  { name: 'Ruby', logo: 'https://cdn.jsdelivr.net/gh/devicons/devicon/icons/ruby/ruby-original.svg' },
  { name: 'PHP', logo: 'https://cdn.jsdelivr.net/gh/devicons/devicon/icons/php/php-original.svg' },
  { name: 'HTML & CSS', logo: 'https://cdn.jsdelivr.net/gh/devicons/devicon/icons/html5/html5-original.svg' },
  { name: 'Django', logo: 'https://cdn.jsdelivr.net/gh/devicons/devicon/icons/django/django-plain.svg' },
];

const SocialProofSection = () => (
  <section className="relative py-24 sm:py-32">
    <div className="mx-auto max-w-7xl px-6 lg:px-8">
      {/* Stats Grid */}
      <div className="mx-auto grid max-w-4xl grid-cols-2 gap-8 lg:grid-cols-4">
        {stats.map((stat) => (
          <div key={stat.label} className="text-center">
            <p
              className="text-4xl font-bold text-[#00e5ff] sm:text-5xl"
              style={{ fontFamily: 'var(--font-syne)' }}
            >
              {stat.value}
            </p>
            <p
              className="mt-2 text-sm text-[#7d8590]"
              style={{ fontFamily: 'var(--font-dm-sans)' }}
            >
              {stat.label}
            </p>
          </div>
        ))}
      </div>
    </div>
  </section>
);

// ============================================================================
// SUPPORTED LANGUAGES / FRAMEWORKS SECTION
// ============================================================================
const SupportedStacksSection = () => (
  <section className="relative py-24 sm:py-32" id="stacks">
    <div
      className="absolute inset-0 -z-10"
      style={{
        background:
          'radial-gradient(ellipse 80% 60% at 50% 50%, rgba(0,229,255,0.08) 0%, transparent 60%)',
      }}
    />

    <div className="mx-auto max-w-6xl px-6 lg:px-8">
      <div className="mx-auto max-w-3xl text-center">
        <p
          className="text-sm font-semibold uppercase tracking-widest text-[#00e5ff]"
          style={{ fontFamily: 'var(--font-dm-mono)' }}
        >
          Languages & Frameworks Supported
        </p>
        <h2
          className="mt-4 text-3xl font-bold tracking-tight text-[#e6edf3] sm:text-5xl"
          style={{ fontFamily: 'var(--font-syne)' }}
        >
          Built for the stacks your team uses
        </h2>
        <p
          className="mt-6 text-lg text-[#7d8590]"
          style={{ fontFamily: 'var(--font-dm-sans)' }}
        >
          Pre-warmed containers with the right toolchains baked in — from systems languages to modern web frameworks.
        </p>
      </div>

      <div className="mx-auto mt-14 grid gap-6 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4">
        {supportedStacks.map((stack) => (
          <div
            key={stack.name}
            className="group flex items-center gap-4 rounded-2xl border border-white/5 bg-white/[0.02] p-4 transition-all duration-300 hover:border-[#00e5ff]/30 hover:shadow-[0_0_30px_rgba(0,229,255,0.08)]"
          >
            <div className="flex h-14 w-14 items-center justify-center rounded-xl bg-white/5">
              {/* Using img to avoid Next/Image remote domain restrictions */}
              <img
                src={stack.logo}
                alt={`${stack.name} logo`}
                className="h-10 w-10 object-contain"
                loading="lazy"
              />
            </div>
            <div>
              <p
                className="text-base font-semibold text-[#e6edf3]"
                style={{ fontFamily: 'var(--font-syne)' }}
              >
                {stack.name}
              </p>
              <p className="text-sm text-[#7d8590]" style={{ fontFamily: 'var(--font-dm-sans)' }}>
                Ready out of the box
              </p>
            </div>
          </div>
        ))}
      </div>
    </div>
  </section>
);

// ============================================================================
// FEATURES SECTION
// ============================================================================
const features = [
  {
    icon: <Terminal className="h-6 w-6" />,
    title: 'Isolated Docker Containers',
    description:
      'Every project runs in its own sandboxed environment with pre-configured runtimes for Python, Node.js, Next.js, and more. No dependency conflicts, ever.',
    gradient: 'from-cyan-500/20 to-blue-500/20',
  },
  {
    icon: <Users className="h-6 w-6" />,
    title: 'Real-Time Collaboration',
    description:
      'See your teammates\' cursors, selections, and edits in real-time. Share terminals, preview changes together, and communicate without leaving the editor.',
    gradient: 'from-purple-500/20 to-pink-500/20',
  },
  {
    icon: <Zap className="h-6 w-6" />,
    title: 'Instant Code Execution',
    description:
      'Pre-warmed container pools mean near-zero cold starts. Run code in 10+ languages with shared terminal access for all team members.',
    gradient: 'from-yellow-500/20 to-orange-500/20',
  },
  {
    icon: <Sparkles className="h-6 w-6" />,
    title: 'AI-Powered Assistance',
    description:
      'Get intelligent code completions and explanations powered by advanced language models. Context-aware suggestions that understand your codebase.',
    gradient: 'from-green-500/20 to-emerald-500/20',
  },
  {
    icon: <GitBranch className="h-6 w-6" />,
    title: 'GitHub Integration',
    description:
      'Open files directly from your repositories, save changes back to GitHub, and collaborate on pull requests — all with OAuth authentication.',
    gradient: 'from-gray-500/20 to-slate-500/20',
  },
  {
    icon: <Shield className="h-6 w-6" />,
    title: 'Enterprise Security',
    description:
      'JWT authentication, role-based access control, file locking, path sanitization, and resource limits keep your code and infrastructure secure.',
    gradient: 'from-red-500/20 to-rose-500/20',
  },
];

const FeaturesSection = () => (
  <section id="features" className="relative py-24 sm:py-32">
    <div className="mx-auto max-w-7xl px-6 lg:px-8">
      {/* Section Header */}
      <div className="mx-auto max-w-2xl text-center">
        <p
          className="text-sm font-semibold uppercase tracking-widest text-[#00e5ff]"
          style={{ fontFamily: 'var(--font-dm-mono)' }}
        >
          Features
        </p>
        <h2
          className="mt-4 text-3xl font-bold tracking-tight text-[#e6edf3] sm:text-5xl"
          style={{ fontFamily: 'var(--font-syne)' }}
        >
          Everything you need to code together
        </h2>
        <p
          className="mt-6 text-lg text-[#7d8590]"
          style={{ fontFamily: 'var(--font-dm-sans)' }}
        >
          A unified platform combining code editing, execution, collaboration, and communication.
        </p>
      </div>

      {/* Features Grid */}
      <div className="mx-auto mt-16 grid max-w-6xl grid-cols-1 gap-6 sm:grid-cols-2 lg:grid-cols-3">
        {features.map((feature) => (
          <div
            key={feature.title}
            className="group relative rounded-2xl border border-white/5 bg-gradient-to-b from-white/[0.03] to-transparent p-8 transition-all duration-500 hover:border-[#00e5ff]/20 hover:shadow-[0_0_40px_rgba(0,229,255,0.1)]"
          >
            <div
              className={`mb-4 inline-flex rounded-xl bg-gradient-to-br ${feature.gradient} p-3 text-[#e6edf3]`}
            >
              {feature.icon}
            </div>
            <h3
              className="text-xl font-semibold text-[#e6edf3]"
              style={{ fontFamily: 'var(--font-syne)' }}
            >
              {feature.title}
            </h3>
            <p
              className="mt-3 text-[#7d8590]"
              style={{ fontFamily: 'var(--font-dm-sans)' }}
            >
              {feature.description}
            </p>
          </div>
        ))}
      </div>
    </div>
  </section>
);

// ============================================================================
// PRICING SECTION
// ============================================================================
const pricingPlans = [
  {
    name: 'Free',
    price: '$0',
    description: 'Perfect for trying out CodeX',
    features: [
      '1 active project',
      '2 team members',
      'Basic container (1GB RAM)',
      'Community support',
      '10+ languages',
    ],
    cta: 'Get Started',
    highlighted: false,
  },
  {
    name: 'Pro',
    price: '$19',
    period: '/month',
    description: 'For professional developers and small teams',
    features: [
      'Unlimited projects',
      '10 team members',
      'Enhanced containers (4GB RAM)',
      'Priority support',
      'AI code assistance',
      'GitHub integration',
      'Custom environments',
    ],
    cta: 'Start Free Trial',
    highlighted: true,
  },
  {
    name: 'Team',
    price: '$49',
    period: '/month',
    description: 'For growing teams that need more',
    features: [
      'Everything in Pro',
      'Unlimited team members',
      'Premium containers (8GB RAM)',
      'Dedicated support',
      'SSO/SAML',
      'Audit logs',
      'Custom integrations',
    ],
    cta: 'Contact Sales',
    highlighted: false,
  },
];

const PricingSection = () => (
  <section id="pricing" className="relative py-24 sm:py-32">
    <div className="mx-auto max-w-7xl px-6 lg:px-8">
      {/* Section Header */}
      <div className="mx-auto max-w-2xl text-center">
        <p
          className="text-sm font-semibold uppercase tracking-widest text-[#00e5ff]"
          style={{ fontFamily: 'var(--font-dm-mono)' }}
        >
          Pricing
        </p>
        <h2
          className="mt-4 text-3xl font-bold tracking-tight text-[#e6edf3] sm:text-5xl"
          style={{ fontFamily: 'var(--font-syne)' }}
        >
          Simple, transparent pricing
        </h2>
        <p
          className="mt-6 text-lg text-[#7d8590]"
          style={{ fontFamily: 'var(--font-dm-sans)' }}
        >
          Start free, scale as you grow. No hidden fees.
        </p>
      </div>

      {/* Pricing Cards */}
      <div className="mx-auto mt-16 grid max-w-5xl grid-cols-1 gap-8 lg:grid-cols-3">
        {pricingPlans.map((plan) => (
          <div
            key={plan.name}
            className={`relative rounded-2xl p-8 transition-all duration-300 ${
              plan.highlighted
                ? 'border-2 border-[#00e5ff]/50 bg-gradient-to-b from-[#00e5ff]/10 to-transparent shadow-[0_0_60px_rgba(0,229,255,0.15)]'
                : 'border border-white/5 bg-white/[0.02]'
            }`}
          >
            {plan.highlighted && (
              <div className="absolute -top-4 left-1/2 -translate-x-1/2">
                <span
                  className="rounded-full bg-[#00e5ff] px-4 py-1 text-xs font-bold text-[#090c10]"
                  style={{ fontFamily: 'var(--font-syne)' }}
                >
                  Most Popular
                </span>
              </div>
            )}

            <h3
              className="text-xl font-semibold text-[#e6edf3]"
              style={{ fontFamily: 'var(--font-syne)' }}
            >
              {plan.name}
            </h3>

            <div className="mt-4 flex items-baseline">
              <span
                className="text-5xl font-bold text-[#e6edf3]"
                style={{ fontFamily: 'var(--font-syne)' }}
              >
                {plan.price}
              </span>
              {plan.period && (
                <span className="ml-1 text-[#7d8590]" style={{ fontFamily: 'var(--font-dm-sans)' }}>
                  {plan.period}
                </span>
              )}
            </div>

            <p
              className="mt-4 text-[#7d8590]"
              style={{ fontFamily: 'var(--font-dm-sans)' }}
            >
              {plan.description}
            </p>

            <ul className="mt-8 space-y-4">
              {plan.features.map((feature) => (
                <li key={feature} className="flex items-start gap-3">
                  <Check className="mt-0.5 h-5 w-5 flex-shrink-0 text-[#00e5ff]" />
                  <span className="text-[#e6edf3]" style={{ fontFamily: 'var(--font-dm-sans)' }}>
                    {feature}
                  </span>
                </li>
              ))}
            </ul>

            <Button
              asChild
              className={`mt-8 w-full font-semibold transition-all duration-300 hover:-translate-y-0.5 ${
                plan.highlighted
                  ? 'bg-[#00e5ff] text-[#090c10] hover:brightness-110'
                  : 'bg-white/5 text-[#e6edf3] hover:bg-white/10'
              }`}
              size="lg"
              style={{ fontFamily: 'var(--font-syne)' }}
            >
              <Link href="/register">{plan.cta}</Link>
            </Button>
          </div>
        ))}
      </div>
    </div>
  </section>
);

// ============================================================================
// TESTIMONIALS SECTION
// ============================================================================
const testimonials = [
  {
    quote:
      'CodeX transformed how our remote team collaborates. The instant container spin-up and real-time editing feels magical.',
    author: 'Sarah Chen',
    role: 'Engineering Lead',
    company: 'TechStart',
    avatar: '/images/avatars/avatar-1.jpg',
  },
  {
    quote:
      'We cut our onboarding time from days to minutes. New developers are productive on day one with pre-configured environments.',
    author: 'Marcus Johnson',
    role: 'CTO',
    company: 'DevFlow',
    avatar: '/images/avatars/avatar-2.jpg',
  },
  {
    quote:
      'The AI assistance is incredibly helpful for code reviews and explanations. It\'s like having a senior dev always available.',
    author: 'Emily Rodriguez',
    role: 'Senior Developer',
    company: 'CloudScale',
    avatar: '/images/avatars/avatar-3.jpg',
  },
];



// ============================================================================
// FAQ SECTION
// ============================================================================
const faqs = [
  {
    question: 'How does CodeX differ from VS Code Live Share?',
    answer:
      'Unlike Live Share, CodeX provides isolated Docker containers for each project, ensuring consistent environments across all team members. You get full code execution, shared terminals, and AI assistance — all in the browser without any local setup.',
  },
  {
    question: 'Is my code secure?',
    answer:
      'Absolutely. All code runs in sandboxed Docker containers with strict resource limits. We use JWT authentication, role-based access control, and path sanitization. Your code never runs on shared infrastructure with other teams.',
  },
  {
    question: 'What programming languages are supported?',
    answer:
      'CodeX supports 10+ programming languages including Python, JavaScript, TypeScript, Java, C++, Go, Rust, Ruby, and more. Our container system can be configured for virtually any runtime or framework.',
  },
  {
    question: 'Can I use my own Docker images?',
    answer:
      'Yes! Team and Enterprise plans allow custom Docker images and environments. You can pre-configure dependencies, tools, and settings to match your exact development workflow.',
  },
  {
    question: 'How does real-time collaboration work?',
    answer:
      'CodeX uses WebSocket-based synchronization with <200ms latency. You see teammates\' cursors and selections in real-time. File locking prevents conflicts, and we\'re working on OT/CRDT support for true simultaneous editing.',
  },
  {
    question: 'Do you offer a free trial?',
    answer:
      'Yes! Our Free plan lets you try CodeX with limited features. Pro and Team plans include a 14-day free trial with full access to all features.',
  },
];

const FAQSection = () => {
  const [openIndex, setOpenIndex] = useState<number | null>(null);

  return (
    <section id="faq" className="relative py-24 sm:py-32">
      <div className="mx-auto max-w-3xl px-6 lg:px-8">
        {/* Section Header */}
        <div className="text-center">
          <p
            className="text-sm font-semibold uppercase tracking-widest text-[#00e5ff]"
            style={{ fontFamily: 'var(--font-dm-mono)' }}
          >
            FAQ
          </p>
          <h2
            className="mt-4 text-3xl font-bold tracking-tight text-[#e6edf3] sm:text-5xl"
            style={{ fontFamily: 'var(--font-syne)' }}
          >
            Frequently asked questions
          </h2>
        </div>

        {/* FAQ List */}
        <div className="mt-16 space-y-4">
          {faqs.map((faq, index) => (
            <div
              key={faq.question}
              className="rounded-2xl border border-white/5 bg-white/[0.02] transition-all duration-300 hover:border-white/10"
            >
              <button
                onClick={() => setOpenIndex(openIndex === index ? null : index)}
                className="flex w-full items-center justify-between p-6 text-left"
              >
                <span
                  className="text-lg font-semibold text-[#e6edf3]"
                  style={{ fontFamily: 'var(--font-syne)' }}
                >
                  {faq.question}
                </span>
                <ChevronDown
                  className={`h-5 w-5 flex-shrink-0 text-[#7d8590] transition-transform duration-300 ${
                    openIndex === index ? 'rotate-180' : ''
                  }`}
                />
              </button>
              <div
                className={`overflow-hidden transition-all duration-300 ${
                  openIndex === index ? 'max-h-96 pb-6' : 'max-h-0'
                }`}
              >
                <p
                  className="px-6 text-[#7d8590]"
                  style={{ fontFamily: 'var(--font-dm-sans)' }}
                >
                  {faq.answer}
                </p>
              </div>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
};

// ============================================================================
// FINAL CTA SECTION
// ============================================================================
const FinalCTASection = () => (
  <section className="relative py-24 sm:py-32">
    <div
      className="absolute inset-0 -z-10"
      style={{
        background:
          'radial-gradient(ellipse 80% 60% at 50% 50%, rgba(0,229,255,0.12) 0%, transparent 60%)',
      }}
    />

    <div className="mx-auto max-w-4xl px-6 text-center lg:px-8">
      <h2
        className="text-4xl font-bold tracking-tight text-[#e6edf3] sm:text-6xl"
        style={{ fontFamily: 'var(--font-syne)' }}
      >
        Ready to transform how your team codes?
      </h2>
      <p
        className="mx-auto mt-6 max-w-2xl text-lg text-[#7d8590]"
        style={{ fontFamily: 'var(--font-dm-sans)' }}
      >
        Join thousands of developers who ship faster with CodeX. 
        Start free, no credit card required.
      </p>

      <div className="mt-12 flex flex-col items-center justify-center gap-4 sm:flex-row">
        <Button
          asChild
          size="lg"
          className="group h-14 px-10 text-base font-bold transition-all duration-300 hover:-translate-y-1"
          style={{
            background: '#00e5ff',
            color: '#090c10',
            fontFamily: 'var(--font-syne)',
            boxShadow: '0 0 50px rgba(0,229,255,0.35)',
          }}
        >
          <Link href="/register" className="flex items-center gap-2">
            Get Started Free
            <ArrowRight className="h-5 w-5 transition-transform group-hover:translate-x-1" />
          </Link>
        </Button>
        <Button
          asChild
          size="lg"
          className="h-14 px-10 text-base font-semibold transition-all duration-300 hover:-translate-y-1"
          style={{
            background: 'transparent',
            color: '#e6edf3',
            border: '1px solid rgba(255,255,255,0.15)',
            fontFamily: 'var(--font-syne)',
          }}
        >
          <Link href="#pricing" className="flex items-center gap-2">
            <MessageSquare className="h-4 w-4" />
            Talk to Sales
          </Link>
        </Button>
      </div>
    </div>
  </section>
);

// ============================================================================
// FOOTER
// ============================================================================
const footerLinks = {
  Product: ['Features', 'Pricing', 'Changelog', 'Documentation'],
  Company: ['About', 'Blog', 'Careers', 'Press'],
  Resources: ['Community', 'Help Center', 'Partners', 'Status'],
  Legal: ['Privacy', 'Terms', 'Security', 'Cookies'],
};

const Footer = () => (
  <footer className="relative border-t border-white/5 py-16">
    <div className="mx-auto max-w-7xl px-6 lg:px-8">
      <div className="grid grid-cols-2 gap-8 lg:grid-cols-6">
        {/* Brand */}
        <div className="col-span-2">
          <div className="flex items-center gap-3">
            <Image
              src="/images/codex-logo.svg"
              alt="CodeX Logo"
              width={40}
              height={40}
              className="h-10 w-10"
            />
            <span
              className="text-2xl font-bold text-[#e6edf3]"
              style={{ fontFamily: 'var(--font-syne)' }}
            >
              CodeX
            </span>
          </div>
          <p
            className="mt-4 max-w-xs text-sm text-[#7d8590]"
            style={{ fontFamily: 'var(--font-dm-sans)' }}
          >
            The real-time collaborative coding platform for modern development teams.
          </p>
        </div>

        {/* Links */}
        {Object.entries(footerLinks).map(([category, links]) => (
          <div key={category}>
            <h4
              className="text-sm font-semibold text-[#e6edf3]"
              style={{ fontFamily: 'var(--font-syne)' }}
            >
              {category}
            </h4>
            <ul className="mt-4 space-y-3">
              {links.map((link) => (
                <li key={link}>
                  <Link
                    href="#"
                    className="text-sm text-[#7d8590] transition-colors hover:text-[#e6edf3]"
                    style={{ fontFamily: 'var(--font-dm-sans)' }}
                  >
                    {link}
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>

      {/* Bottom */}
      <div className="mt-16 flex flex-col items-center justify-between gap-4 border-t border-white/5 pt-8 sm:flex-row">
        <p className="text-sm text-[#7d8590]" style={{ fontFamily: 'var(--font-dm-sans)' }}>
          © {new Date().getFullYear()} CodeX. All rights reserved.
        </p>
        <div className="flex items-center gap-6">
          {['Twitter', 'GitHub', 'Discord'].map((social) => (
            <Link
              key={social}
              href="#"
              className="text-sm text-[#7d8590] transition-colors hover:text-[#e6edf3]"
              style={{ fontFamily: 'var(--font-dm-sans)' }}
            >
              {social}
            </Link>
          ))}
        </div>
      </div>
    </div>
  </footer>
);

// ============================================================================
// MAIN PAGE COMPONENT
// ============================================================================
export default function Page() {
  return (
    <>
      {/* CodeX dark background */}
      <div
        aria-hidden="true"
        className="fixed inset-0 -z-10 bg-[#090c10]"
      />
      {/* Subtle grid overlay */}
      <div
        aria-hidden="true"
        className="fixed inset-0 -z-10"
        style={{
          backgroundImage:
            'linear-gradient(rgba(0,229,255,0.02) 1px, transparent 1px), linear-gradient(90deg, rgba(0,229,255,0.02) 1px, transparent 1px)',
          backgroundSize: '80px 80px',
        }}
      />

      <main className="relative h-dvh overflow-y-auto">
        <HeroSection />
        <ProblemSection />
        <TransformationSection />
        <SocialProofSection />
        <SupportedStacksSection />
        <FeaturesSection />
        <PricingSection />
        
        <FAQSection />
        <FinalCTASection />
        <Footer />
      </main>
    </>
  );
}
