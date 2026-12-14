/**
 * Generates the static page served in place of a removed package version.
 */
export function generateRemovedPackageHtml(name: string, version: string): string {
  const packageName = escapeHtml(`${name}@${version}`);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex">
  <title>Package removed</title>
  <style>
    body {
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      background: #f6f7f8;
      color: #111;
    }
    main {
      max-width: 40rem;
      padding: 2rem;
      text-align: center;
    }
    h1 {
      font-size: 1.75rem;
      margin: 0 0 1rem;
    }
    p {
      line-height: 1.6;
    }
    code {
      background: #e8eaed;
      padding: 0.15em 0.35em;
      border-radius: 0.25rem;
    }
  </style>
</head>
<body>
  <main>
    <h1>Package removed</h1>
    <p><code>${packageName}</code> is no longer available.</p>
    <p>It may have been removed or replaced by its author.</p>
  </main>
</body>
</html>
`;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, char => {
    switch (char) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&#39;';
    }
  });
}
