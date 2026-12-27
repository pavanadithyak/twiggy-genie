import Link from 'next/link';

export default function Home() {
  return (
    <main className="page">
      <div className="card hero">
        <h1>Twiggy Genie</h1>
        <p className="hero-tagline">Hot food, fast chat.</p>
        <p>Order food with Twiggy Genie in chat. Show a preview, then confirm.</p>
        <div className="row" style={{ marginTop: 16 }}>
          <Link href="/signup" className="btn">
            Sign up
          </Link>
          <Link href="/login" className="btn secondary">
            Log in
          </Link>
          <Link href="/chat" className="btn secondary">
            Open chat
          </Link>
        </div>
      </div>
    </main>
  );
}
