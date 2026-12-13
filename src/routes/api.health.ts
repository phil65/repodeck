import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/api/health')({
  server: {
    handlers: {
      GET: async () => {
        return new Response(
          JSON.stringify({
            ok: true,
            service: 'repodeck',
            commit: process.env.APP_COMMIT ?? '',
            mirror: process.env.REPODECK_MIRROR === '1',
            timestamp: new Date().toISOString(),
          }),
          {
            status: 200,
            headers: {
              'content-type': 'application/json',
              'cache-control': 'no-store',
            },
          },
        )
      },
    },
  },
})
