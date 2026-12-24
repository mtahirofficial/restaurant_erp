import type { Metadata } from 'next';
import './globals.css';
import './pos-workspace.css';
import { WorkspaceShell } from './workspace-shell';

export const metadata: Metadata = {
  title: 'Restaurant ERP Admin',
  description: 'Multi-branch restaurant administration',
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en">
      <body>
        <WorkspaceShell>{children}</WorkspaceShell>
      </body>
    </html>
  );
}
