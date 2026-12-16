import '@/styles/lite.css';
import { LiteApp } from './LiteApp';

// Keep the entry document tied to the running release, as on the full console.
export const dynamic = 'force-dynamic';

export default function LitePage() {
  return <LiteApp />;
}
