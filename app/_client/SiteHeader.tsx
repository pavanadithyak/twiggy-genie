import Link from 'next/link';

export function SiteHeader() {
  return (
    <header className="site-header">
      <Link href="/" className="brand">
        <span className="brand-mark" aria-hidden="true">
          TG
        </span>
        <span className="brand-text">Twiggy Genie</span>
      </Link>
      <nav className="site-nav" aria-label="Main">
        <Link href="/chat">Chat</Link>
        <Link href="/profile">Profile</Link>
        <Link href="/login">Log in</Link>
        <Link href="/signup" className="nav-cta">
          Sign up
        </Link>
      </nav>
    </header>
  );
}
