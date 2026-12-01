import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Fragment, useEffect, useState } from "react";
import api from "@/lib/api-client";
import { useAuth } from "@/lib/auth-context";
import {
  PageHeader,
  Card,
  StatusPill,
  fmtMoney,
  fmtDate,
  daysBetween,
} from "@/components/ledger-ui";
import {
  Banknote,
  Lock,
  ArrowUpFromLine,
  FileMinus,
  FilePlus,
  Sparkles,
  Eye,
  Receipt,
  CreditCard,
  FileText,
  Download,
} from "lucide-react";
import { TableSkeleton } from "@/components/skeletons";
import { toast } from "sonner";
import { InvoiceDetailModal, ProformaDetailModal } from "@/components/document-view";

export const Route = createFileRoute("/app/queue")({
  component: QueuePage,
});

function parseYMD(s?: string | null): Date | null {
  if (!s) return null;
  const m = String(s).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) {
    const d = new Date(s);
    return isNaN(d.getTime())
      ? null
      : new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  }
  return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
}

function diffDaysUTC(from?: string | null, to?: string | null): number {
  const a = parseYMD(from);
  const b = parseYMD(to);
  if (!a || !b) return 0;
  return Math.max(0, Math.round((b.getTime() - a.getTime()) / 86400000));
}

type Row = {
  kind: "sale" | "purchase";
  id: string;
  invoice_number: string;
  amount: number;
  po_number: string | null;
  advance: number;
  balance: number;
  amount_paid: number;
  due_date: string | null;
  issue_date: string | null;
  status: string;
  party: string;
  /** Raw document from the list endpoint — powers the read-only View modal. */
  raw: any;
};

export function QueuePage({
  openInvoice,
  openInvoiceKind,
  onOpenInvoiceHandled,
}: {
  openInvoice?: string;
  openInvoiceKind?: "sale" | "purchase";
  onOpenInvoiceHandled?: () => void;
} = {}) {
  const { isAdmin, isTreasury: isTreasuryRole, user } = useAuth();
  const isTreasury = isTreasuryRole || isAdmin;
  const qc = useQueryClient();
  const [treasuryTab, setTreasuryTab] = useState<
    "queue" | "receipts" | "supplier-payments" | "notes"
  >("queue");
  const [side, setSide] = useState<"all" | "sale" | "purchase">("all");
  const [viewInv, setViewInv] = useState<{ kind: "sale" | "purchase"; raw: any } | null>(null);
  const field = (obj: any, ...keys: string[]) => {
    for (const key of keys) {
      const value = obj?.[key];
      if (value !== undefined && value !== null && value !== "") return value;
    }
    return null;
  };

  const salesQ = useQuery({
    queryKey: ["queue-sales"],
    queryFn: async () => {
      const data = await api.invoices.list();
      return data
        .filter((i: any) => ["approved", "funded", "advanced", "overdue"].includes(i.status))
        .sort((a: any, b: any) =>
          (a.dueDate ?? a.due_date ?? "9999").localeCompare(b.dueDate ?? b.due_date ?? "9999"),
        );
    },
  });

  const purchasesQ = useQuery({
    queryKey: ["queue-purchases"],
    queryFn: async () => {
      const data = await api.purchaseInvoices.list();
      return data
        .filter((p: any) =>
          [
            "approved_for_payment",
            "partially_paid",
            "approved",
            "funded",
            "advanced",
            "overdue",
          ].includes(p.status),
        )
        .sort((a: any, b: any) =>
          (a.dueDate ?? a.due_date ?? "9999").localeCompare(b.dueDate ?? b.due_date ?? "9999"),
        );
    },
  });

  useEffect(() => {
    if (!openInvoice || !openInvoiceKind) return;
    const source = openInvoiceKind === "sale" ? salesQ.data : purchasesQ.data;
    const invoice = (source ?? []).find((item: any) => item.id === openInvoice);
    if (!invoice) return;
    setViewInv({
      kind: openInvoiceKind,
      raw:
        openInvoiceKind === "sale"
          ? { ...invoice, debtor: invoice.debtor ?? { name: invoice.counterparty ?? "—" } }
          : { ...invoice, supplier_name: invoice.supplier_name ?? invoice.counterparty ?? "—" },
    });
    onOpenInvoiceHandled?.();
  }, [openInvoice, openInvoiceKind, salesQ.data, purchasesQ.data, onOpenInvoiceHandled]);

  // Live advance lookup by PO number — DB is source of truth
  const salePos = Array.from(
    new Set(((salesQ.data ?? []) as any[]).map((i) => (i.po_number ?? "").trim()).filter(Boolean)),
  );
  const purPos = Array.from(
    new Set(
      ((purchasesQ.data ?? []) as any[]).map((p) => (p.po_number ?? "").trim()).filter(Boolean),
    ),
  );

  const advLookupQ = useQuery({
    queryKey: ["queue-advances", salePos, purPos],
    enabled: salePos.length > 0 || purPos.length > 0,
    queryFn: async () => {
      const map: Record<string, number> = {};
      const fetchSide = async (s: "sales" | "purchase", pos: string[]) => {
        if (!pos.length) return;
        const allOrders = await api.purchaseOrders.list();
        const poRows = allOrders.filter((o: any) => o.side === s && pos.includes(o.po_number));
        const ids = poRows.map((r: any) => r.id);
        const idToPo = new Map<string, string>(poRows.map((r: any) => [r.id, r.po_number]));
        if (!ids.length) return;
        const allAdvances = await api.advances.list();
        const advs = allAdvances.filter(
          (a: any) =>
            a.side === s &&
            ids.includes(a.purchaseOrderId ?? a.purchase_order_id) &&
            a.status !== "refunded",
        );
        for (const a of advs as any[]) {
          const po = idToPo.get(a.purchase_order_id);
          if (!po) continue;
          map[`${s}::${po}`] = (map[`${s}::${po}`] ?? 0) + Number(a.amount);
        }
      };
      await Promise.all([fetchSide("sales", salePos), fetchSide("purchase", purPos)]);
      return map;
    },
  });
  const advMap = advLookupQ.data ?? {};
  const advFor = (s: "sales" | "purchase", po?: string | null) =>
    po ? Number(advMap[`${s}::${po.trim()}`] ?? 0) : 0;

  const closeSale = useMutation({
    mutationFn: async ({
      id,
      amount_received,
      receipt_date,
      amount,
      due_date,
    }: {
      id: string;
      amount_received: number;
      receipt_date: string;
      amount: number;
      due_date: string | null;
    }) => {
      const short_payment = Math.max(0, +(amount - amount_received).toFixed(2));
      const late_days = diffDaysUTC(due_date, receipt_date);
      const patch: any = {
        status: "paid",
        paid_date: receipt_date,
        amount_received,
        receipt_date,
        short_payment,
        late_days,
      };
      await api.invoices.update(id, patch);
    },
    onSuccess: (_d, vars) => {
      qc.invalidateQueries({ queryKey: ["queue-sales"] });
      qc.invalidateQueries({ queryKey: ["invoices"] });
      const ld = diffDaysUTC(vars.due_date, vars.receipt_date);
      const sp = Math.max(0, +(vars.amount - vars.amount_received).toFixed(2));
      toast.success(
        `Invoice closed · ${ld} late day${ld === 1 ? "" : "s"}${sp > 0 ? ` · short ${fmtMoney(sp)}` : ""}`,
      );
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : "Failed"),
  });

  const payPurchase = useMutation({
    mutationFn: async ({
      id,
      amount_paid,
      paid_date,
      payment_reference,
    }: {
      id: string;
      amount_paid: number;
      paid_date: string;
      payment_reference: string;
    }) => {
      // Status is derived from amountPaid vs the payable: full → paid,
      // partial → partially_paid. The purchase invoice itself never creates
      // stock — it only records the supplier payable being settled.
      // UTR-first: the payment reference is mandatory and stored on the invoice.
      await api.purchaseInvoices.update(id, {
        amount_paid,
        paid_date,
        payment_reference: payment_reference,
      });
    },
    onSuccess: (_d, vars) => {
      qc.invalidateQueries({ queryKey: ["queue-purchases"] });
      qc.invalidateQueries({ queryKey: ["purchase_invoices"] });
      toast.success(vars.amount_paid > 0 ? "Payment recorded" : "Payment cleared");
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : "Failed"),
  });

  // Approved proforma advances awaiting funding (treasury marks paid/received → records advance)
  const proformasQ = useQuery({
    queryKey: ["queue-proformas"],
    queryFn: async () => {
      const data = await api.purchaseOrders.list();
      // Never surface closed proformas for funding (cancelled/expired/converted keep
      // the old proforma_status, but the document lifecycle has ended).
      return data.filter(
        (p: any) =>
          !["cancelled", "expired", "converted_to_po"].includes(p.status) &&
          p.proforma_status === "approved",
      );
    },
  });

  const [fundFor, setFundFor] = useState<any | null>(null);
  const [fundUtr, setFundUtr] = useState("");
  const fundProforma = useMutation({
    mutationFn: async ({ p, utr }: { p: any; utr: string }) => {
      const today = new Date().toISOString().slice(0, 10);
      if (!utr.trim()) throw new Error("UTR / payment reference is required");
      await api.purchaseOrders.update(p.id, {
        proforma_status: "funded",
        proforma_funded_by: user!.id,
        proforma_funded_at: new Date().toISOString(),
        proforma_funded_amount: Number(p.amount),
        proforma_funding_reference: utr.trim(),
      });
      await api.advances.create({
        clientId: p.client_id,
        side: p.side,
        purchaseOrderId: p.id,
        amount: Number(p.amount),
        advanceDate: today,
        reference: utr.trim(),
        status: "open",
      });
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["queue-proformas"] });
      qc.invalidateQueries({ queryKey: ["proformas"] });
      qc.invalidateQueries({ queryKey: ["advances"] });
      toast.success("Proforma funded — advance recorded");
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : "Failed"),
  });

  // Resolve counterparty names for proformas (debtor for sales, supplier/vendor for purchase)
  const partiesQ = useQuery({
    queryKey: ["queue-parties"],
    queryFn: async () => {
      const [debtors, suppliers, vendors] = await Promise.all([
        api.debtors.list(),
        api.suppliers.list(),
        api.vendors.list(),
      ]);
      const map: Record<string, string> = {};
      for (const d of debtors) map[d.id] = d.name;
      for (const s of suppliers) map[s.id] = s.company_name ?? s.companyName ?? s.name;
      for (const v of vendors) map[v.id] = v.name;
      return map;
    },
  });
  const partyMap = partiesQ.data ?? {};
  const pfParty = (p: any) =>
    (p.side === "sales" ? partyMap[p.debtor_id] : partyMap[p.vendor_id]) ?? "—";

  const notesQ = useQuery({
    queryKey: ["queue-notes"],
    queryFn: async () => {
      const data = await api.creditDebitNotes.list();
      return [...data].sort((a: any, b: any) =>
        String(b.note_date ?? b.noteDate ?? b.created_at ?? b.createdAt ?? "").localeCompare(
          String(a.note_date ?? a.noteDate ?? a.created_at ?? a.createdAt ?? ""),
        ),
      );
    },
  });
  const approvedNotes = (notesQ.data ?? []).filter((n: any) => n.status === "approved");

  const receiptsQ = useQuery({
    queryKey: ["queue-receipts"],
    queryFn: async () => {
      const data = await api.paymentReceipts.list();
      return [...data].sort((a: any, b: any) =>
        String(b.receipt_date ?? b.receiptDate ?? b.verified_at ?? b.verifiedAt ?? b.submitted_at ?? b.submittedAt ?? "").localeCompare(
          String(a.receipt_date ?? a.receiptDate ?? a.verified_at ?? a.verifiedAt ?? a.submitted_at ?? a.submittedAt ?? ""),
        ),
      );
    },
  });

  const supplierPaymentsQ = useQuery({
    queryKey: ["queue-supplier-payments"],
    queryFn: async () => {
      const res = await api.bulkPayments.history();
      const payments = (res?.payments ?? []) as any[];
      return payments
        .filter((p: any) => {
          const debtor = String(p.debtor_id ?? p.debtorId ?? "");
          return debtor.startsWith("vendor_") || debtor.startsWith("supplier_");
        })
        .sort((a: any, b: any) =>
          String(b.payment_date ?? b.paymentDate ?? b.created_at ?? b.createdAt ?? "").localeCompare(
            String(a.payment_date ?? a.paymentDate ?? a.created_at ?? a.createdAt ?? ""),
          ),
        );
    },
  });

  // ── Payment / receipt history (closed invoices) ──
  const historyQ = useQuery({
    queryKey: ["queue-history"],
    queryFn: async () => {
      const [sales, purchases] = await Promise.all([
        api.invoices.list(),
        api.purchaseInvoices.list(),
      ]);
      const rows: Array<{
        kind: "sale" | "purchase";
        invoice_number: string;
        party: string;
        amount: number;
        amount_paid: number;
        paid_date: string | null;
        status: string;
        receipt_date?: string | null;
        amountReceived?: number | null;
      }> = [];
      for (const i of sales) {
        const s = i as any;
        if (s.status === "paid" || s.status === "partially_paid") {
          rows.push({
            kind: "sale",
            invoice_number: s.invoice_number,
            party: partyMap[s.debtor_id] ?? "—",
            amount: Number(s.amount ?? s.grand_total ?? 0),
            amount_paid: Number(s.amountReceived) || 0,
            paid_date: s.paid_date ?? null,
            status: s.status,
            receipt_date: s.receipt_date ?? null,
            amountReceived: s.amountReceived ?? null,
          });
        }
      }
      for (const p of purchases) {
        const pi = p as any;
        if (pi.status === "paid" || pi.status === "partially_paid") {
          rows.push({
            kind: "purchase",
            invoice_number: pi.invoice_number,
            party: pi.supplier_name ?? "—",
            amount: Number(pi.amount ?? pi.grand_total ?? 0),
            amount_paid: Number(pi.amount_paid) || 0,
            paid_date: pi.paid_date ?? null,
            status: pi.status,
          });
        }
      }
      rows.sort((a, b) => {
        const da = a.paid_date ? new Date(a.paid_date).getTime() : 0;
        const db = b.paid_date ? new Date(b.paid_date).getTime() : 0;
        return db - da;
      });
      return rows;
    },
  });

  const applyNote = useMutation({
    mutationFn: async (note: any) => {
      const amount = Number(note.amount);
      const signed = note.kind === "debit" ? amount : -amount; // debit increases invoice, credit decreases
      if (note.invoiceId ?? note.invoice_id ?? note.invoice?.id) {
        const invId = note.invoiceId ?? note.invoice_id ?? note.invoice?.id;
        const currAmt = Number(note.invoice?.amount ?? 0);
        const newAmount = Math.max(0, currAmt + signed);
        await api.invoices.update(invId, { amount: newAmount });
      } else if (note.purchaseInvoiceId ?? note.purchase_invoice_id ?? note.purchase?.id) {
        const invId = note.purchaseInvoiceId ?? note.purchase_invoice_id ?? note.purchase?.id;
        const currAmt = Number(note.purchase?.amount ?? 0);
        const newAmount = Math.max(0, currAmt + signed);
        await api.purchaseInvoices.update(invId, { amount: newAmount });
      } else {
        throw new Error("Note has no linked invoice — cannot apply");
      }
      const noteId = note.id;
      await api.creditDebitNotes.update(noteId, { status: "applied" });
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["queue-notes"] });
      qc.invalidateQueries({ queryKey: ["queue-sales"] });
      qc.invalidateQueries({ queryKey: ["queue-purchases"] });
      qc.invalidateQueries({ queryKey: ["invoices"] });
      qc.invalidateQueries({ queryKey: ["purchase_invoices"] });
      qc.invalidateQueries({ queryKey: ["credit-debit-notes"] });
      qc.invalidateQueries({ queryKey: ["tally-records"] });
      qc.invalidateQueries({ queryKey: ["tally-overview"] });
      toast.success("Note applied to invoice");
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : "Failed"),
  });

  const [closeFor, setCloseFor] = useState<Row | null>(null);
  const [payFor, setPayFor] = useState<Row | null>(null);
  const [viewPf, setViewPf] = useState<any | null>(null);

  const rows: Row[] = [
    ...((salesQ.data ?? []) as Array<Record<string, any>>).map((i): Row => {
      // Goods invoices now store the net amount (grand total − advances) and
      // the deducted advance. Fall back to the legacy PO-number lookup for
      // invoices created before those fields existed.
      const storedAdv = Number(i.advance_deducted ?? 0);
      const advance = storedAdv > 0 ? storedAdv : advFor("sales", i.po_number);
      const amount = Number(i.amount ?? i.grand_total ?? 0);
      return {
        kind: "sale",
        id: i.id,
        invoice_number: i.invoice_number,
        amount,
        po_number: i.po_number ?? null,
        advance,
        balance: storedAdv > 0 ? Math.max(0, amount) : Math.max(0, amount - advance),
        amount_paid: 0,
        due_date: i.due_date,
        issue_date: i.issue_date,
        status: i.status,
        party: partyMap[i.debtor_id] ?? i.debtor?.name ?? "—",
        raw: i,
      };
    }),
    ...((purchasesQ.data ?? []) as Array<Record<string, any>>).map((p): Row => {
      // Purchase invoices now store the net payable (grand total − advances)
      // and the deducted advance. Fall back to the legacy PO-number lookup for
      // invoices created before those fields existed.
      const storedAdv = Number(p.advance_deducted ?? 0);
      const advance = storedAdv > 0 ? storedAdv : advFor("purchase", p.po_number);
      const amount = Number(p.amount ?? p.grand_total ?? 0);
      return {
        kind: "purchase",
        id: p.id,
        invoice_number: p.invoice_number,
        amount,
        po_number: p.goods_po_number ?? p.po_number ?? null,
        advance,
        // New-style invoices carry balance_due (net payable − amount paid).
        balance:
          p.balance_due != null
            ? Math.max(0, Number(p.balance_due))
            : Math.max(0, amount - advance),
        amount_paid: Number(p.amount_paid) || 0,
        due_date: p.due_date,
        issue_date: p.issue_date,
        status: p.status,
        party: p.supplier_name ?? partyMap[p.vendor_id] ?? p.vendor?.name ?? "—",
        raw: p,
      };
    }),
  ]
    .filter((r) => side === "all" || r.kind === side)
    .sort((a, b) => (a.due_date ?? "9999").localeCompare(b.due_date ?? "9999"));

  const balanceToPay = rows.filter((r) => r.kind === "purchase").reduce((s, r) => s + r.balance, 0);
  const balanceToReceive = rows.filter((r) => r.kind === "sale").reduce((s, r) => s + r.balance, 0);
  const advancesAppliedOut = rows
    .filter((r) => r.kind === "purchase")
    .reduce((s, r) => s + r.advance, 0);
  const advancesAppliedIn = rows
    .filter((r) => r.kind === "sale")
    .reduce((s, r) => s + r.advance, 0);

  return (
    <div>
      <PageHeader
        eyebrow={isTreasury ? "Treasury desk" : isAdmin ? "Operations" : "Approved queue"}
        title="Funding queue"
        icon={<Banknote className="h-5 w-5" />}
        description={
          isTreasury
            ? "Approved invoices awaiting settlement. Advances already paid against the same PO are deducted from the amount due."
            : "Approved invoices in the funding workflow. Cash actions are restricted to the treasury team."
        }
      />

      <div className="mx-auto w-full max-w-[1440px] space-y-6 px-4 py-6 md:px-8 md:py-8">
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
          <Card title="Supplier balance due">
            <div className="num text-3xl text-sem-attention">{fmtMoney(balanceToPay)}</div>
            <div className="mt-1 text-xs text-muted-foreground">Net of advances against PO</div>
          </Card>
          <Card title="Advances applied (AP)">
            <div className="num text-3xl text-primary">{fmtMoney(advancesAppliedOut)}</div>
            <div className="mt-1 text-xs text-muted-foreground">Already paid to suppliers</div>
          </Card>
          <Card title="Customer balance expected">
            <div className="num text-3xl text-primary">{fmtMoney(balanceToReceive)}</div>
            <div className="mt-1 text-xs text-muted-foreground">Net of advances against PO</div>
          </Card>
          <Card title="Advances applied (AR)">
            <div className="num text-3xl text-sem-success">{fmtMoney(advancesAppliedIn)}</div>
            <div className="mt-1 text-xs text-muted-foreground">Already received from customers</div>
          </Card>
        </div>

        <div className="flex flex-wrap gap-2 border-b border-border pb-2">
          {[
            { key: "queue", label: "Funding queue", icon: Banknote },
            { key: "receipts", label: "Receipts", icon: Receipt },
            { key: "supplier-payments", label: "Supplier payments", icon: CreditCard },
            { key: "notes", label: "Credit / Debit notes", icon: FileText },
          ].map((tab) => {
            const Icon = tab.icon;
            return (
              <button
                key={tab.key}
                onClick={() => setTreasuryTab(tab.key as typeof treasuryTab)}
                className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs transition ${
                  treasuryTab === tab.key
                    ? "bg-primary/10 text-primary"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                <Icon className="h-3.5 w-3.5" /> {tab.label}
              </button>
            );
          })}
        </div>

        <div className={treasuryTab === "queue" ? "space-y-6" : "hidden"}>
        <div className="flex flex-wrap gap-2">
          {(["all", "sale", "purchase"] as const).map((s) => (
            <button
              key={s}
              onClick={() => setSide(s)}
              className={`rounded-full border px-3 py-1 text-xs uppercase tracking-widest transition ${
                side === s
                  ? "border-primary bg-primary/10 text-primary"
                  : "border-border text-muted-foreground hover:text-foreground"
              }`}
            >
              {s === "all" ? "All" : s === "sale" ? "Sales (AR)" : "Purchases (AP)"}
            </button>
          ))}
        </div>

        <Card>
          {salesQ.isLoading || purchasesQ.isLoading ? (
            <TableSkeleton rows={5} cols={10} />
          ) : rows.length === 0 ? (
            <div className="py-10 text-center text-sm text-muted-foreground">
              <Banknote className="mx-auto mb-3 h-8 w-8 opacity-40" />
              No approved invoices in the queue.
            </div>
          ) : (
            <div className="-mx-5 overflow-x-auto table-wrap">
              <table className="table-premium w-full text-sm">
                <thead className="text-xs uppercase tracking-widest text-muted-foreground">
                  <tr className="border-b border-border">
                    <th className="px-5 py-2 text-left font-normal">Type</th>
                    <th className="px-5 py-2 text-left font-normal">Invoice</th>
                    <th className="px-5 py-2 text-left font-normal">Counterparty</th>
                    <th className="px-5 py-2 text-right font-normal">Gross</th>
                    <th className="px-5 py-2 text-right font-normal">Advance applied</th>
                    <th className="px-5 py-2 text-right font-normal">Balance remaining</th>
                    <th className="px-5 py-2 text-left font-normal">Due</th>
                    <th className="px-5 py-2 text-right font-normal">Late days</th>
                    <th className="px-5 py-2 text-left font-normal">Status</th>
                    <th className="px-5 py-2 text-left font-normal">UTR</th>
                    <th className="sticky right-0 hidden bg-card px-5 py-2 text-right font-normal md:table-cell">
                      Action
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => {
                    const dpd = r.due_date && r.status !== "paid" ? daysBetween(r.due_date) : 0;
                    const lateDays = Math.max(0, dpd);
                    return (
                      <Fragment key={`${r.kind}-${r.id}`}>
                        <tr className="border-b border-border/60 hover:bg-muted/30">
                          <td className="px-5 py-3">
                            <span
                              className={`inline-flex items-center rounded-full px-2 py-0.5 text-[10px] uppercase tracking-widest ${
                                r.kind === "sale"
                                  ? "bg-primary/15 text-primary"
                                  : "bg-sem-attention/15 text-sem-attention"
                              }`}
                            >
                              {r.kind === "sale" ? "Sale (AR)" : "Purchase (AP)"}
                            </span>
                          </td>
                          <td className="px-5 py-3">
                            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                              <span className="font-mono text-xs">{r.invoice_number}</span>
                              <button
                                onClick={() =>
                                  setViewInv({
                                    kind: r.kind,
                                    // List payloads don't nest the party — reuse the
                                    // counterparty the queue already resolved.
                                    raw:
                                      r.kind === "sale"
                                        ? { ...r.raw, debtor: r.raw.debtor ?? { name: r.party } }
                                        : {
                                            ...r.raw,
                                            supplier_name: r.raw.supplier_name ?? r.party,
                                          },
                                  })
                                }
                                className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-0.5 text-[10px] font-sans text-muted-foreground hover:border-primary hover:text-primary"
                                title="View invoice details"
                              >
                                <Eye className="h-3 w-3" /> View
                              </button>
                            </div>
                            {r.po_number && (
                              <div className="text-[10px] text-muted-foreground">
                                PO {r.po_number}
                              </div>
                            )}
                          </td>
                          <td className="px-5 py-3">{r.party}</td>
                          <td className="px-5 py-3 text-right num">{fmtMoney(r.amount)}</td>
                          <td className="px-5 py-3 text-right num text-primary">
                            {r.advance > 0 ? `− ${fmtMoney(r.advance)}` : "—"}
                          </td>
                          <td
                            className={`px-5 py-3 text-right num font-medium ${r.kind === "sale" ? "text-sem-success" : "text-sem-attention"}`}
                          >
                            {fmtMoney(r.balance)}
                          </td>
                          <td className="px-5 py-3 text-sm">{fmtDate(r.due_date)}</td>
                          <td
                            className={`px-5 py-3 text-right num ${lateDays > 0 ? "text-destructive" : "text-muted-foreground"}`}
                          >
                            {lateDays}
                          </td>
                          <td className="px-5 py-3">
                            <StatusPill status={r.status} />
                          </td>
                          <td className="px-5 py-3">
                            {r.kind === "sale" && (r.raw?.utr_reference || r.raw?.payment_amount != null) ? (
                              <div className="flex flex-col items-start gap-0.5">
                                {r.raw?.utr_reference ? (
                                  <span
                                    className="max-w-[140px] truncate font-mono text-xs text-foreground"
                                    title={String(r.raw.utr_reference)}
                                  >
                                    {String(r.raw.utr_reference)}
                                  </span>
                                ) : null}
                                {r.raw?.payment_amount != null && (
                                  <span className="num text-[10px] text-muted-foreground">
                                    {fmtMoney(Number(r.raw.payment_amount))}
                                  </span>
                                )}
                              </div>
                            ) : (
                              <span className="text-muted-foreground">—</span>
                            )}
                          </td>
                          <td className="sticky right-0 hidden bg-card px-5 py-3 text-right md:table-cell">
                            <button
                              onClick={() =>
                                setViewInv({
                                  kind: r.kind,
                                  raw:
                                    r.kind === "sale"
                                      ? { ...r.raw, debtor: r.raw.debtor ?? { name: r.party } }
                                      : { ...r.raw, supplier_name: r.raw.supplier_name ?? r.party },
                                })
                              }
                              className="inline-flex items-center gap-1 rounded-md border border-border px-2.5 py-1 text-xs text-muted-foreground hover:border-primary hover:text-primary"
                            >
                              <Eye className="h-3 w-3" /> View
                            </button>
                          </td>
                        </tr>
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </Card>

        <Card title="Approved proforma advances — ready to fund">
          {proformasQ.isLoading ? (
            <TableSkeleton rows={3} cols={8} />
          ) : (proformasQ.data ?? []).length === 0 ? (
            <div className="py-6 text-center text-sm text-muted-foreground">
              No approved proformas waiting to be funded.
            </div>
          ) : (
            <div className="-mx-5 overflow-x-auto table-wrap">
              <table className="table-premium w-full text-sm">
                <thead className="text-xs uppercase tracking-widest text-muted-foreground">
                  <tr className="border-b border-border">
                    <th className="px-5 py-2 text-left font-normal">Proforma</th>
                    <th className="px-5 py-2 text-left font-normal">PO #</th>
                    <th className="px-5 py-2 text-left font-normal">Side</th>
                    <th className="px-5 py-2 text-left font-normal">Counterparty</th>
                    <th className="px-5 py-2 text-right font-normal">Advance amount</th>
                    <th className="px-5 py-2 text-left font-normal">Issued</th>
                    <th className="px-5 py-2 text-right font-normal">Action</th>
                  </tr>
                </thead>
                <tbody>
                  {(proformasQ.data ?? []).map((p: any) => (
                    <tr key={p.id} className="border-b border-border/60 hover:bg-muted/30">
                      <td className="px-5 py-3">
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                          <span className="font-mono text-xs">{p.proforma_number ?? "—"}</span>
                          <button
                            onClick={() => setViewPf(p)}
                            className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-0.5 text-[10px] font-sans text-muted-foreground hover:border-primary hover:text-primary"
                            title="View proforma details"
                          >
                            <Eye className="h-3 w-3" /> View
                          </button>
                        </div>
                      </td>
                      <td className="px-5 py-3 font-mono text-xs">{p.po_number}</td>
                      <td className="px-5 py-3 text-[10px] uppercase tracking-widest text-muted-foreground">
                        {p.side}
                      </td>
                      <td className="px-5 py-3">{pfParty(p)}</td>
                      <td className="px-5 py-3 text-right num">{fmtMoney(p.amount)}</td>
                      <td className="px-5 py-3 text-sm">
                        {fmtDate(p.proforma_date ?? p.issue_date)}
                      </td>
                      <td className="px-5 py-3 text-right">
                        {isTreasury ? (
                          <button
                            onClick={() => { setFundFor(p); setFundUtr(""); }}
                            disabled={fundProforma.isPending}
                            className="inline-flex items-center gap-1 whitespace-nowrap rounded-md border border-sem-attention/50 px-2.5 py-1 text-xs text-sem-attention hover:bg-sem-attention/10 disabled:opacity-60"
                          >
                            {p.side === "sales" ? "Mark received" : "Mark paid"}
                          </button>
                        ) : (
                          <span className="inline-flex items-center gap-1 text-[10px] uppercase tracking-widest text-muted-foreground">
                            <Lock className="h-3 w-3" /> Treasury only
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>

        {fundFor && (
          <div className="fixed inset-0 z-50 grid place-items-center bg-black/60 p-4" onClick={() => setFundFor(null)}>
            <div className="w-full max-w-md rounded-xl border border-border bg-card p-5" onClick={(e) => e.stopPropagation()}>
              <h3 className="font-display text-lg">Fund proforma advance</h3>
              <p className="mt-1 text-sm text-muted-foreground">
                {fundFor.proforma_number ?? fundFor.po_number} — {fmtMoney(fundFor.amount)}
              </p>
              <label className="mt-4 block text-xs uppercase tracking-widest text-muted-foreground">UTR / payment reference *</label>
              <input
                className="inp mt-1 w-full"
                value={fundUtr}
                onChange={(e) => setFundUtr(e.target.value)}
                placeholder="Enter UTR / reference"
                autoFocus
              />
              <div className="mt-4 flex justify-end gap-2">
                <button onClick={() => setFundFor(null)} className="rounded-md border border-border px-3 py-1.5 text-xs">Cancel</button>
                <button
                  onClick={() => fundProforma.mutate({ p: fundFor, utr: fundUtr }, { onSuccess: () => setFundFor(null) })}
                  disabled={fundProforma.isPending || !fundUtr.trim()}
                  className="rounded-md border border-primary/50 px-3 py-1.5 text-xs text-primary hover:bg-primary/10 disabled:opacity-60"
                >
                  {fundProforma.isPending ? "Funding…" : "Fund"}
                </button>
              </div>
            </div>
          </div>
        )}
        {viewInv && (
          <InvoiceDetailModal
            invoice={viewInv.raw}
            kind={viewInv.kind}
            onClose={() => setViewInv(null)}
            actions={{
              fund: {
                label: viewInv.kind === "sale" ? "Fund" : "Mark paid",
                onClick: () => {
                  const row = rows.find((r) => r.id === viewInv.raw?.id && r.kind === viewInv.kind);
                  if (!row) return;
                  setViewInv(null);
                  if (row.kind === "sale") setCloseFor(row);
                  else setPayFor(row);
                },
                disabled: !isTreasury,
              },
            }}
          />
        )}
        {viewPf && <ProformaDetailModal pf={viewPf} onClose={() => setViewPf(null)} />}

        <Card title="Approved credit / debit notes — ready to apply">
          {notesQ.isLoading ? (
            <TableSkeleton rows={3} cols={8} />
          ) : approvedNotes.length === 0 ? (
            <div className="py-6 text-center text-sm text-muted-foreground">
              No approved notes waiting to be applied.
            </div>
          ) : (
            <div className="-mx-5 overflow-x-auto table-wrap">
              <table className="table-premium w-full text-sm">
                <thead className="text-xs uppercase tracking-widest text-muted-foreground">
                  <tr className="border-b border-border">
                    <th className="px-5 py-2 text-left font-normal">Type</th>
                    <th className="px-5 py-2 text-left font-normal">Number</th>
                    <th className="px-5 py-2 text-left font-normal">Linked invoice</th>
                    <th className="px-5 py-2 text-left font-normal">Counterparty</th>
                    <th className="px-5 py-2 text-right font-normal">Invoice now</th>
                    <th className="px-5 py-2 text-right font-normal">Adjustment</th>
                    <th className="px-5 py-2 text-right font-normal">After apply</th>
                    <th className="px-5 py-2 text-right font-normal">Action</th>
                  </tr>
                </thead>
                <tbody>
                  {approvedNotes.map((n: any) => {
                    const Icon = n.kind === "credit" ? FileMinus : FilePlus;
                    const inv = n.invoice ?? n.purchase;
                    const linkLabel = n.invoice
                      ? `Sale · ${n.invoice.invoice_number}`
                      : n.purchase
                        ? `Purchase · ${n.purchase.invoice_number}`
                        : "Unlinked";
                    const amt = Number(n.amount);
                    const signed = n.kind === "debit" ? amt : -amt;
                    const current = inv ? Number(inv.amount) : 0;
                    const after = Math.max(0, current + signed);
                    const canApply = isTreasury && !!inv;
                    return (
                      <tr key={n.id} className="border-b border-border/60 hover:bg-muted/30">
                        <td className="px-5 py-3">
                          <span
                            className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[10px] uppercase tracking-widest ${n.kind === "credit" ? "border-primary/30 text-primary" : "border-border-strong text-muted-foreground"}`}
                          >
                            <Icon className="h-3 w-3" />
                            {n.kind}
                          </span>
                        </td>
                        <td className="px-5 py-3 font-mono text-xs">{n.note_number}</td>
                        <td className="px-5 py-3 font-mono text-xs">{linkLabel}</td>
                        <td className="px-5 py-3 text-muted-foreground">{n.counterparty ?? "—"}</td>
                        <td className="px-5 py-3 text-right num">
                          {inv ? fmtMoney(current) : "—"}
                        </td>
                        <td
                          className={`px-5 py-3 text-right num ${signed < 0 ? "text-primary" : "text-sem-attention"}`}
                        >
                          {signed < 0 ? `− ${fmtMoney(amt)}` : `+ ${fmtMoney(amt)}`}
                        </td>
                        <td className="px-5 py-3 text-right num font-medium">
                          {inv ? fmtMoney(after) : "—"}
                        </td>
                        <td className="px-5 py-3 text-right">
                          {!inv ? (
                            <span className="text-[10px] uppercase tracking-widest text-muted-foreground">
                              No linked invoice
                            </span>
                          ) : canApply ? (
                            <button
                              onClick={() => applyNote.mutate(n)}
                              disabled={applyNote.isPending}
                              className="inline-flex items-center gap-1 whitespace-nowrap rounded-md border border-primary/50 px-2.5 py-1 text-xs text-primary hover:bg-primary/10 disabled:opacity-60"
                            >
                              <Sparkles className="h-3 w-3" /> Apply to invoice
                            </button>
                          ) : (
                            <span className="inline-flex items-center gap-1 text-[10px] uppercase tracking-widest text-muted-foreground">
                              <Lock className="h-3 w-3" /> Treasury only
                            </span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </Card>

        <Card title="Payment history">
          {historyQ.isLoading ? (
            <TableSkeleton rows={4} cols={7} />
          ) : historyQ.data?.length === 0 ? (
            <div className="py-6 text-center text-sm text-muted-foreground">
              No payments recorded yet.
            </div>
          ) : (
            <div className="-mx-5 overflow-x-auto table-wrap">
              <table className="table-premium w-full text-sm">
                <thead className="text-xs uppercase tracking-widest text-muted-foreground">
                  <tr className="border-b border-border">
                    <th className="px-5 py-2 text-left font-normal">Type</th>
                    <th className="px-5 py-2 text-left font-normal">Invoice</th>
                    <th className="px-5 py-2 text-left font-normal">Counterparty</th>
                    <th className="px-5 py-2 text-right font-normal">Gross</th>
                    <th className="px-5 py-2 text-right font-normal">Paid / received</th>
                    <th className="px-5 py-2 text-left font-normal">Status</th>
                    <th className="px-5 py-2 text-left font-normal">Date</th>
                  </tr>
                </thead>
                <tbody>
                  {(historyQ.data ?? []).map((h: any, idx: number) => (
                    <tr key={idx} className="border-b border-border/60 hover:bg-muted/30">
                      <td className="px-5 py-3">
                        <span
                          className={`inline-flex items-center rounded-full px-2 py-0.5 text-[10px] uppercase tracking-widest ${
                            h.kind === "sale"
                              ? "bg-primary/15 text-primary"
                              : "bg-sem-attention/15 text-sem-attention"
                          }`}
                        >
                          {h.kind === "sale" ? "Sale (AR)" : "Purchase (AP)"}
                        </span>
                      </td>
                      <td className="px-5 py-3 font-mono text-xs">{h.invoice_number}</td>
                      <td className="px-5 py-3 text-muted-foreground">{h.party}</td>
                      <td className="px-5 py-3 text-right num">{fmtMoney(h.amount)}</td>
                      <td className="px-5 py-3 text-right num">{fmtMoney(h.amount_paid)}</td>
                      <td className="px-5 py-3">
                        <StatusPill status={h.status} />
                      </td>
                      <td className="px-5 py-3 text-sm text-muted-foreground">
                        {h.paid_date ? fmtDate(h.paid_date) : "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
        </div>

        {treasuryTab === "receipts" && (
          <Card title="Customer receipts">
            <p className="mb-4 text-xs text-muted-foreground">
              Verified money received from customers, including receipts imported from Tally XML.
            </p>
            {receiptsQ.isLoading ? (
              <TableSkeleton rows={4} cols={8} />
            ) : (receiptsQ.data ?? []).length === 0 ? (
              <div className="py-8 text-center text-sm text-muted-foreground">
                <Receipt className="mx-auto mb-3 h-8 w-8 opacity-40" />
                No customer receipts recorded yet.
              </div>
            ) : (
              <div className="-mx-5 overflow-x-auto table-wrap">
                <table className="table-premium w-full text-sm">
                  <thead className="text-xs uppercase tracking-widest text-muted-foreground">
                    <tr className="border-b border-border">
                      <th className="px-5 py-2 text-left font-normal">Date</th>
                      <th className="px-5 py-2 text-left font-normal">Invoice</th>
                      <th className="px-5 py-2 text-right font-normal">Amount</th>
                      <th className="px-5 py-2 text-left font-normal">UTR</th>
                      <th className="px-5 py-2 text-left font-normal">Mode</th>
                      <th className="px-5 py-2 text-left font-normal">Account</th>
                      <th className="px-5 py-2 text-left font-normal">Status</th>
                      <th className="px-5 py-2 text-left font-normal">Submitted</th>
                      <th className="px-5 py-2 text-left font-normal">Tally XML</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(receiptsQ.data ?? []).map((r: any) => {
                      const date = field(r, "receipt_date", "receiptDate");
                      return (
                        <tr key={r.id} className="border-b border-border/60 hover:bg-muted/30">
                          <td className="px-5 py-3 text-sm">{date ? fmtDate(String(date)) : "—"}</td>
                          <td className="px-5 py-3 font-mono text-xs">
                            {field(r, "invoice_number", "invoiceNumber") ?? "—"}
                          </td>
                          <td className="px-5 py-3 text-right num">{fmtMoney(r.amount)}</td>
                          <td className="px-5 py-3 font-mono text-xs">{field(r, "utr") ?? "—"}</td>
                          <td className="px-5 py-3">{field(r, "payment_mode", "paymentMode") ?? "—"}</td>
                          <td className="px-5 py-3 text-muted-foreground">
                            {field(r, "collection_account", "collectionAccount") ?? "—"}
                          </td>
                          <td className="px-5 py-3">
                            <StatusPill status={field(r, "status") ?? "submitted"} />
                          </td>
                          <td className="px-5 py-3 text-xs text-muted-foreground">
                            {field(r, "submitted_by", "submittedBy") ?? "—"}
                          </td>
                          <td className="px-5 py-3">
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                api.paymentReceipts.downloadReceiptTallyXml(r.id, `${field(r, "receipt_number", "receiptNumber") || r.id.slice(0, 8)}.xml`);
                              }}
                              className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-[10px] text-muted-foreground hover:border-primary hover:text-primary"
                              title="Download Tally XML import"
                            >
                              <Download className="h-3 w-3" /> XML
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        )}

        {treasuryTab === "supplier-payments" && (
          <Card title="Supplier payments">
            <p className="mb-4 text-xs text-muted-foreground">
              Payments made to suppliers, including batches and Tally XML payment vouchers.
            </p>
            {supplierPaymentsQ.isLoading ? (
              <TableSkeleton rows={4} cols={9} />
            ) : (supplierPaymentsQ.data ?? []).length === 0 ? (
              <div className="py-8 text-center text-sm text-muted-foreground">
                <CreditCard className="mx-auto mb-3 h-8 w-8 opacity-40" />
                No supplier payments recorded yet.
              </div>
            ) : (
              <div className="-mx-5 overflow-x-auto table-wrap">
                <table className="table-premium w-full text-sm">
                  <thead className="text-xs uppercase tracking-widest text-muted-foreground">
                    <tr className="border-b border-border">
                      <th className="px-5 py-2 text-left font-normal">Date</th>
                      <th className="px-5 py-2 text-left font-normal">Supplier</th>
                      <th className="px-5 py-2 text-right font-normal">Amount</th>
                      <th className="px-5 py-2 text-left font-normal">Reference</th>
                      <th className="px-5 py-2 text-left font-normal">Tally voucher</th>
                      <th className="px-5 py-2 text-right font-normal">Invoices closed</th>
                      <th className="px-5 py-2 text-right font-normal">Remaining</th>
                      <th className="px-5 py-2 text-left font-normal">Mode</th>
                      <th className="px-5 py-2 text-left font-normal">Source</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(supplierPaymentsQ.data ?? []).map((p: any) => {
                      const date = field(p, "payment_date", "paymentDate");
                      return (
                        <tr key={p.id} className="border-b border-border/60 hover:bg-muted/30">
                          <td className="px-5 py-3 text-sm">{date ? fmtDate(String(date)) : "—"}</td>
                          <td className="px-5 py-3">
                            {field(p, "debtor_name", "debtorName", "supplier_name", "supplierName") ?? "—"}
                          </td>
                          <td className="px-5 py-3 text-right num">{fmtMoney(p.amount)}</td>
                          <td className="px-5 py-3 font-mono text-xs">{field(p, "reference") ?? "—"}</td>
                          <td className="px-5 py-3 font-mono text-xs">
                            {field(p, "voucher_number", "voucherNumber") ?? "—"}
                          </td>
                          <td className="px-5 py-3 text-right num">
                            {field(p, "invoices_closed", "invoicesClosed") ?? 0}
                          </td>
                          <td className="px-5 py-3 text-right num">{fmtMoney(p.remaining)}</td>
                          <td className="px-5 py-3">{field(p, "mode") ?? "—"}</td>
                          <td className="px-5 py-3">
                            {field(p, "source") === "tally" ? (
                              <span className="rounded-full bg-primary/10 px-2 py-0.5 text-[10px] uppercase tracking-widest text-primary">
                                Tally XML
                              </span>
                            ) : (
                              <span className="text-xs text-muted-foreground">Manual / bulk</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        )}

        {treasuryTab === "notes" && (
          <Card title="Credit / Debit notes">
            <p className="mb-4 text-xs text-muted-foreground">
              All credit and debit notes, including those created from Tally XML imports.
            </p>
            {notesQ.isLoading ? (
              <TableSkeleton rows={4} cols={9} />
            ) : (notesQ.data ?? []).length === 0 ? (
              <div className="py-8 text-center text-sm text-muted-foreground">
                <FileText className="mx-auto mb-3 h-8 w-8 opacity-40" />
                No credit or debit notes recorded yet.
              </div>
            ) : (
              <div className="-mx-5 overflow-x-auto table-wrap">
                <table className="table-premium w-full text-sm">
                  <thead className="text-xs uppercase tracking-widest text-muted-foreground">
                    <tr className="border-b border-border">
                      <th className="px-5 py-2 text-left font-normal">Type</th>
                      <th className="px-5 py-2 text-left font-normal">Number</th>
                      <th className="px-5 py-2 text-left font-normal">Date</th>
                      <th className="px-5 py-2 text-left font-normal">Counterparty</th>
                      <th className="px-5 py-2 text-left font-normal">Linked invoice</th>
                      <th className="px-5 py-2 text-right font-normal">Amount</th>
                      <th className="px-5 py-2 text-left font-normal">Status</th>
                      <th className="px-5 py-2 text-left font-normal">Source</th>
                      <th className="px-5 py-2 text-left font-normal">Reason</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(notesQ.data ?? []).map((n: any) => {
                      const Icon = n.kind === "credit" ? FileMinus : FilePlus;
                      const date = field(n, "note_date", "noteDate");
                      return (
                        <tr key={n.id} className="border-b border-border/60 hover:bg-muted/30">
                          <td className="px-5 py-3">
                            <span className="inline-flex items-center gap-1 text-[10px] uppercase tracking-widest">
                              <Icon className="h-3.5 w-3.5" /> {n.kind}
                            </span>
                          </td>
                          <td className="px-5 py-3 font-mono text-xs">{field(n, "note_number", "noteNumber") ?? "—"}</td>
                          <td className="px-5 py-3 text-sm">{date ? fmtDate(String(date)) : "—"}</td>
                          <td className="px-5 py-3">{field(n, "counterparty") ?? "—"}</td>
                          <td className="px-5 py-3 font-mono text-xs">
                            {field(n, "applied_invoice_number", "appliedInvoiceNumber") ?? "—"}
                          </td>
                          <td className="px-5 py-3 text-right num">{fmtMoney(n.amount)}</td>
                          <td className="px-5 py-3">
                            <StatusPill status={field(n, "status") ?? "pending"} />
                          </td>
                          <td className="px-5 py-3">
                            {field(n, "source") === "tally" ? (
                              <span className="rounded-full bg-primary/10 px-2 py-0.5 text-[10px] uppercase tracking-widest text-primary">
                                Tally XML
                              </span>
                            ) : (
                              <span className="text-xs text-muted-foreground">Manual</span>
                            )}
                          </td>
                          <td className="px-5 py-3 text-xs text-muted-foreground">
                            {field(n, "reason") ?? field(n, "notes") ?? "—"}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        )}
      </div>

      {closeFor && (
        <CloseSaleModal
          row={closeFor}
          onClose={() => setCloseFor(null)}
          onSubmit={(vals) => {
            closeSale.mutate(
              { id: closeFor.id, amount: closeFor.balance, due_date: closeFor.due_date, ...vals },
              { onSuccess: () => setCloseFor(null) },
            );
          }}
        />
      )}
      {payFor && (
        <PayPurchaseModal
          row={payFor}
          onClose={() => setPayFor(null)}
          onSubmit={(vals) => {
            payPurchase.mutate(
              { id: payFor.id, ...vals },
              { onSuccess: () => setPayFor(null) },
            );
          }}
        />
      )}
    </div>
  );
}

function PayPurchaseModal({
  row,
  onClose,
  onSubmit,
}: {
  row: Row;
  onClose: () => void;
  onSubmit: (v: { amount_paid: number; paid_date: string; payment_reference: string }) => void;
}) {
  const [amt, setAmt] = useState(String(row.balance));
  const [date, setDate] = useState(new Date().toISOString().slice(0, 10));
  const [utr, setUtr] = useState("");
  const alreadyPaid = row.amount_paid || 0;
  // amountPaid on the invoice is cumulative — this payment adds to what's paid.
  const payNow = Number(amt) || 0;
  const totalPaid = Math.round((alreadyPaid + payNow) * 100) / 100;
  const outstanding = Math.max(0, +(row.balance - payNow).toFixed(2));
  const full = totalPaid >= row.amount - 0.005;
  return (
    <div
      className="fixed inset-0 z-50 grid place-items-center bg-black/60 p-4 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        className="max-h-[92vh] w-full max-w-md overflow-y-auto rounded-xl border border-border bg-card p-5 shadow-vault"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 className="mb-4 font-display text-lg">Record payment · {row.invoice_number}</h3>
        <div className="space-y-3 text-sm">
          <div className="rounded-md border border-border bg-background/40 p-3 text-xs text-muted-foreground space-y-1">
            <div>
              Supplier payable: <span className="num text-foreground">{fmtMoney(row.amount)}</span>
            </div>
            <div>
              Already paid: <span className="num text-sem-success">{fmtMoney(alreadyPaid)}</span>
            </div>
            <div>
              Balance due: <span className="num text-sem-attention">{fmtMoney(row.balance)}</span> · Due{" "}
              {fmtDate(row.due_date)}
            </div>
            <div className="pt-1 text-[10px]">
              Paying the full balance flips the invoice to Paid; a partial amount marks it Partially
              Paid. The purchase invoice never touches stock — it only settles the supplier payable.
            </div>
          </div>
          <label className="block">
            <span className="mb-1 block text-xs uppercase tracking-widest text-muted-foreground">
              Amount to pay now
            </span>
            <input
              type="number"
              step="0.01"
              min="0"
              value={amt}
              onChange={(e) => setAmt(e.target.value)}
              className="w-full rounded-md border border-border bg-background p-2"
            />
          </label>
          <label className="block">
            <span className="mb-1 block text-xs uppercase tracking-widest text-muted-foreground">
              Payment date
            </span>
            <input
              type="date"
              value={date}
              onChange={(e) => setDate(e.target.value)}
              className="w-full rounded-md border border-border bg-background p-2"
            />
          </label>
          <label className="block">
            <span className="mb-1 block text-xs uppercase tracking-widest text-muted-foreground">
              UTR / payment reference *
            </span>
            <input
              required
              value={utr}
              onChange={(e) => setUtr(e.target.value)}
              placeholder="e.g. UTIB1234567 — paste the UTR first"
              className="w-full rounded-md border border-border bg-background p-2"
            />
          </label>
          <p className="text-[10px] text-muted-foreground">
            The UTR is stored on the invoice before the payment is recorded.
          </p>
          <div className="grid grid-cols-2 gap-3">
            <div className="rounded-md border border-border bg-background/40 p-3">
              <div className="text-[10px] uppercase tracking-widest text-muted-foreground">
                Total paid after
              </div>
              <div className="num text-lg text-sem-success">{fmtMoney(totalPaid)}</div>
            </div>
            <div className="rounded-md border border-border bg-background/40 p-3">
              <div className="text-[10px] uppercase tracking-widest text-muted-foreground">
                Remaining after
              </div>
              <div className={`num text-lg ${outstanding > 0 ? "text-sem-attention" : "text-sem-success"}`}>
                {fmtMoney(outstanding)}
              </div>
            </div>
          </div>
        </div>
        <div className="mt-5 flex justify-end gap-2">
          <button onClick={onClose} className="rounded-md border border-border px-4 py-2 text-sm">
            Cancel
          </button>
          <button
            onClick={() => {
              if (!utr.trim()) {
                toast.error("Enter the UTR / payment reference before recording the payment");
                return;
              }
              onSubmit({ amount_paid: totalPaid, paid_date: date, payment_reference: utr.trim() });
            }}
            className="inline-flex items-center gap-2 rounded-[10px] bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground shadow-sm transition-all hover:-translate-y-px hover:shadow-md"
          >
            <ArrowUpFromLine className="h-3.5 w-3.5" />
            {full ? "Mark paid" : "Record partial payment"}
          </button>
        </div>
      </div>
    </div>
  );
}

function CloseSaleModal({
  row,
  onClose,
  onSubmit,
}: {
  row: Row;
  onClose: () => void;
  onSubmit: (v: { amount_received: number; receipt_date: string }) => void;
}) {
  const [amt, setAmt] = useState(String(row.balance));
  const [date, setDate] = useState(new Date().toISOString().slice(0, 10));
  const short = Math.max(0, +(row.balance - Number(amt || 0)).toFixed(2));
  const late = diffDaysUTC(row.due_date, date);
  return (
    <div
      className="fixed inset-0 z-50 grid place-items-center bg-black/60 p-4 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        className="max-h-[92vh] w-full max-w-md overflow-y-auto rounded-xl border border-border bg-card p-5 shadow-vault"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 className="mb-4 font-display text-lg">Close sales invoice {row.invoice_number}</h3>
        <div className="space-y-3 text-sm">
          <div className="rounded-md border border-border bg-background/40 p-3 text-xs text-muted-foreground space-y-1">
            <div>
              Gross: <span className="num text-foreground">{fmtMoney(row.amount)}</span>
            </div>
            {row.advance > 0 && (
              <div>
                Advance received:{" "}
                <span className="num text-primary">− {fmtMoney(row.advance)}</span>
              </div>
            )}
            <div>
              Balance expected: <span className="num text-sem-success">{fmtMoney(row.balance)}</span> ·
              Due {fmtDate(row.due_date)}
            </div>
          </div>
          <label className="block">
            <span className="mb-1 block text-xs uppercase tracking-widest text-muted-foreground">
              Amount received
            </span>
            <input
              type="number"
              step="0.01"
              min="0"
              value={amt}
              onChange={(e) => setAmt(e.target.value)}
              className="w-full rounded-md border border-border bg-background p-2"
            />
          </label>
          <label className="block">
            <span className="mb-1 block text-xs uppercase tracking-widest text-muted-foreground">
              Receipt date
            </span>
            <input
              type="date"
              value={date}
              onChange={(e) => setDate(e.target.value)}
              className="w-full rounded-md border border-border bg-background p-2"
            />
          </label>
          <div className="grid grid-cols-2 gap-3">
            <div className="rounded-md border border-border bg-background/40 p-3">
              <div className="text-[10px] uppercase tracking-widest text-muted-foreground">
                Short payment
              </div>
              <div className={`num text-lg ${short > 0 ? "text-destructive" : "text-sem-success"}`}>
                {fmtMoney(short)}
              </div>
            </div>
            <div className="rounded-md border border-border bg-background/40 p-3">
              <div className="text-[10px] uppercase tracking-widest text-muted-foreground">
                Late days
              </div>
              <div className={`num text-lg ${late > 0 ? "text-sem-attention" : "text-sem-success"}`}>
                {late}
              </div>
            </div>
          </div>
        </div>
        <div className="mt-5 flex justify-end gap-2">
          <button onClick={onClose} className="rounded-md border border-border px-4 py-2 text-sm">
            Cancel
          </button>
          <button
            onClick={() => onSubmit({ amount_received: Number(amt), receipt_date: date })}
            className="rounded-[10px] bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground shadow-sm transition-all hover:-translate-y-px hover:shadow-md"
          >
            Close invoice
          </button>
        </div>
      </div>
    </div>
  );
}
