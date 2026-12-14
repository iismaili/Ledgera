import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  poweredByHeader: false,
  productionBrowserSourceMaps: false,
  reactStrictMode: true,
  transpilePackages: ['@ledgera/config', '@ledgera/contracts', '@ledgera/money'],
};

export default nextConfig;
