import React from 'react';
import { createRoot } from 'react-dom/client';
import { PrintingApp } from '../src/pos/PrintingApp';
import '../src/style.css';
import type { OfflineGrant } from '../src/auth';

const state = globalThis as typeof globalThis & {
  printingCheck: { actions: string[]; failInvoice: boolean };
};
state.printingCheck = { actions: [], failInvoice: false };
const grant = {
  permissions: [
    'printing.settings',
    'printing.history.view',
    'printing.kitchen',
    'printing.invoice',
  ],
} as OfflineGrant;
createRoot(document.getElementById('root')!).render(
  <PrintingApp
    grant={grant}
    onBack={() => state.printingCheck.actions.push('back')}
    onPrintKitchen={async (order, item) => {
      state.printingCheck.actions.push(`kitchen:${order}:${item}`);
    }}
    onPrintInvoice={async (id) => {
      state.printingCheck.actions.push(`invoice:${id}`);
      if (state.printingCheck.failInvoice) throw new Error('Invoice test failure');
    }}
  />,
);
