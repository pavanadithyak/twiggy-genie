import Link from 'next/link';

export default function Home() {
  return (
    <main className="page">
      <div className="card">
        <h1>Twiggy Genie</h1>
        <p>Order food with Twiggy Genie in chat. Show a preview, then confirm.</p>
        <div className="row">
          <Link href="/signup">Sign up</Link>
          <Link href="/login">Log in</Link>
          <Link href="/chat">Open chat</Link>
        </div>
      </div>
    </main>
  );
}
