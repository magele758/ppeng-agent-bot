import '@/styles/lite.css';
import { HomeConsole } from './HomeConsole';

// The entry document must always reference chunks from the running release.
export const dynamic = 'force-dynamic';

export default function Home() {
  return <HomeConsole />;
}
