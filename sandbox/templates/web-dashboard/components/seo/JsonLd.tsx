// Renders structured data as <script type="application/ld+json">. Escapes '<' so
// a payload value can't break out of the script tag. Pass a plain object from the
// typed builders in @/lib/seo (organizationJsonLd / breadcrumbJsonLd / ...).
export function JsonLd({ data }: { data: Record<string, unknown> }) {
  const json = JSON.stringify(data).replace(/</g, '\\u003c');
  return <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: json }} />;
}
