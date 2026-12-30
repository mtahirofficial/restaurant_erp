import type { NextConfig } from 'next';
import { PHASE_DEVELOPMENT_SERVER } from 'next/constants';

const nextConfig = (phase: string): NextConfig => ({
  distDir: phase === PHASE_DEVELOPMENT_SERVER ? '.next-dev' : '.next',
  allowedDevOrigins: ['127.0.0.1'],
  turbopack: {
    resolveAlias: Object.fromEntries(
      ['precision', 'offline-auth', 'pos', 'printing', 'inventory-units', 'cloud-invoice'].map(
        (name) => ['./' + name + '.js', '../../packages/business-logic/src/' + name + '.ts'],
      ),
    ),
  },
});
export default nextConfig;
