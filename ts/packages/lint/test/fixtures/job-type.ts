import { Obj, Str } from "@seroni/schema";
import { jobType, parseJobType } from "@seroni/usecase";

const InvoiceExport = Obj({ invoiceId: Str() });
declare const fromConfig: string;
const KINDS = ["orders:billing:export", "orders:billing:import"] as const;

export const bad = [
  jobType("orders:billing:*", InvoiceExport), // want: job-type
  jobType("Orders:export", InvoiceExport), // want: job-type
  jobType(fromConfig, InvoiceExport), // want: job-type
  jobType(`orders:${fromConfig}`, InvoiceExport), // want: job-type
];

export const good = [
  jobType("orders:billing:export", InvoiceExport),
  jobType("orders:Billing.v2_x-y:export", InvoiceExport, { payloadName: "InvoiceExport" }),
  KINDS.map((k) => jobType(k, InvoiceExport)),
  parseJobType(fromConfig, InvoiceExport),
];
