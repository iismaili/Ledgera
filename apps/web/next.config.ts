import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  poweredByHeader: false,
  productionBrowserSourceMaps: false,
  reactStrictMode: true,
  serverExternalPackages: ['tesseract.js', '@tesseract.js-data/tur'],
  transpilePackages: ['@ledgera/config', '@ledgera/contracts', '@ledgera/money'],
  webpack(config, { isServer }) {
    if (
      !isServer &&
      config.optimization?.splitChunks &&
      typeof config.optimization.splitChunks === 'object'
    ) {
      const existingGroups = config.optimization.splitChunks.cacheGroups ?? {};
      config.optimization.splitChunks.cacheGroups = {
        ...existingGroups,
        ledgeraShared: {
          name: 'ledgera-shared',
          test: /[\\/](apps[\\/]web[\\/]src[\\/](components[\\/]ui|lib)|packages[\\/](money|contracts|config))[\\/]/,
          chunks: 'all',
          minChunks: 2,
          enforce: true,
          priority: 30,
          reuseExistingChunk: true,
        },
      };
    }
    return config;
  },
};

export default nextConfig;
