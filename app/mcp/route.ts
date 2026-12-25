import type { AuthInfo } from '@modelcontextprotocol/server';
import { createMcpHandler, withMcpAuth } from 'mcp-handler';
import { registerTwiggyTools } from '@/lib/mcp/tools';
import { authenticateToken } from '@/lib/services/auth';

const handler = createMcpHandler(
  (server) => {
    registerTwiggyTools(server);
  },
  { serverInfo: { name: 'twiggy-genie', version: '1.0.0' } },
);

// Bearer token per user. The user id comes from the token, never from tool input.
async function verifyToken(_req: Request, bearerToken?: string): Promise<AuthInfo | undefined> {
  if (!bearerToken) return undefined;
  try {
    const userId = await authenticateToken(bearerToken);
    if (!userId) return undefined;
    return {
      token: bearerToken,
      clientId: userId,
      scopes: ['twiggy'],
      extra: { userId },
    };
  } catch {
    return undefined;
  }
}

const authHandler = withMcpAuth(handler, verifyToken, {
  required: true,
  requiredScopes: [],
  resourceMetadataPath: '/.well-known/oauth-protected-resource',
});

export { authHandler as GET, authHandler as POST };
