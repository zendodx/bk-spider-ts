import type { Metadata } from 'next';
import './globals.css';
import { ThemeProvider } from '@/lib/theme';
import { CityProvider } from '@/lib/CityContext';

export const metadata: Metadata = {
  title: 'BK找房',
  description: '贝壳房源数据采集与分析工具',
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="zh-CN">
      <body>
        <ThemeProvider>
          <CityProvider>
            {children}
          </CityProvider>
        </ThemeProvider>
      </body>
    </html>
  );
}
