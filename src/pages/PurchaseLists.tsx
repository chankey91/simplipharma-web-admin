import React, { useEffect, useMemo, useState } from 'react';
import {
  Autocomplete,
  Box,
  Typography,
  Paper,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  Chip,
  Button,
  IconButton,
  Dialog,
  DialogTitle,
  DialogContent,
  DialogActions,
  Link as MuiLink,
  LinearProgress,
  TextField,
} from '@mui/material';
import { Visibility, OpenInNew, ShoppingBag, FileDownload } from '@mui/icons-material';
import { useQuery } from '@tanstack/react-query';
import { format } from 'date-fns';
import { useSearchParams } from 'react-router-dom';
import { Loading } from '../components/Loading';
import {
  getPurchaseLists,
  getPurchaseListItems,
  publishPurchaseListNet,
  subscribeOpenPurchaseLists,
  subscribePurchaseListItems,
  assignRemainingItemVendor,
  itemIsRemaining,
  itemRemainingNeed,
  type PurchaseList,
  type PurchaseListItem,
} from '../services/purchaseLists';
import { useVendors } from '../hooks/useVendors';
import { VendorFormDialog } from '../components/VendorFormDialog';
import type { Vendor } from '../types';
import { useTableSort } from '../hooks/useTableSort';
import { SortableTableHeadCell } from '../components/SortableTableHeadCell';
import { applyDirection, compareAsc } from '../utils/tableSort';
import { useAppDialog } from '../context/AppDialogProvider';
import { useQueryClient } from '@tanstack/react-query';
import { Refresh } from '@mui/icons-material';
import { exportPurchaseListSummary } from '../utils/purchaseListSummaryExport';

function toDate(value: unknown): Date | null {
  if (value && typeof value === 'object' && 'toDate' in value) {
    const d = (value as { toDate: () => Date }).toDate();
    return d instanceof Date && !isNaN(d.getTime()) ? d : null;
  }
  if (value instanceof Date && !isNaN(value.getTime())) return value;
  return null;
}

function statusColor(status: string): 'default' | 'success' | 'warning' | 'error' | 'info' {
  switch (status) {
    case 'confirmed':
      return 'success';
    case 'open':
      return 'info';
    case 'superseded':
      return 'default';
    case 'found':
      return 'success';
    case 'partial':
      return 'warning';
    case 'not_found':
      return 'error';
    default:
      return 'default';
  }
}

export const PurchaseListsPage: React.FC = () => {
  const [searchParams, setSearchParams] = useSearchParams();
  const deepLinkId = searchParams.get('list');
  const queryClient = useQueryClient();
  const { alert } = useAppDialog();
  const { data: lists, isLoading, error } = useQuery({
    queryKey: ['purchaseLists'],
    queryFn: getPurchaseLists,
  });
  const { sortKey, sortDirection, requestSort } = useTableSort('publishedAt', 'desc');
  const [detailList, setDetailList] = useState<PurchaseList | null>(null);
  const [runningNow, setRunningNow] = useState(false);
  const [exportingId, setExportingId] = useState('');

  const handleRunNow = async () => {
    setRunningNow(true);
    try {
      const result = await publishPurchaseListNet();
      queryClient.invalidateQueries({ queryKey: ['purchaseLists'] });
      const eliminated = result.eliminatedCount ?? 0;
      const reduced = result.reducedCount ?? 0;
      if (result.itemCount === 0) {
        await alert(result.message || 'Nothing to publish — all need is covered or no picked up orders.', {
          severity: 'info',
        });
      } else {
        await alert(
          `Published ${result.itemCount} medicines (net remaining).` +
            (eliminated || reduced
              ? ` Eliminated ${eliminated} covered; reduced ${reduced} partially covered.`
              : '') +
            ' Prior open lists superseded.',
          { severity: 'success' }
        );
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to run purchase job';
      await alert(message, { severity: 'error' });
    } finally {
      setRunningNow(false);
    }
  };

  const downloadSummary = async (row: PurchaseList) => {
    setExportingId(row.id);
    try {
      const items = await getPurchaseListItems(row.id);
      await exportPurchaseListSummary(row, items);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Could not download this purchase list';
      await alert(message, { severity: 'error' });
    } finally {
      setExportingId('');
    }
  };

  useEffect(() => {
    if (!deepLinkId || !lists?.length) return;
    const match = lists.find((l) => l.id === deepLinkId);
    if (match) {
      setDetailList(match);
      setSearchParams({}, { replace: true });
    }
  }, [deepLinkId, lists, setSearchParams]);

  const sorted = useMemo(() => {
    const list = [...(lists || [])];
    list.sort((a, b) => {
      switch (sortKey) {
        case 'fromDate':
          return applyDirection(compareAsc(a.fromDate, b.fromDate), sortDirection);
        case 'status':
          return applyDirection(compareAsc(a.status, b.status), sortDirection);
        case 'itemCount':
          return applyDirection(compareAsc(a.itemCount ?? 0, b.itemCount ?? 0), sortDirection);
        default: {
          const ta = toDate(a.confirmedAt)?.getTime() ?? toDate(a.publishedAt)?.getTime() ?? 0;
          const tb = toDate(b.confirmedAt)?.getTime() ?? toDate(b.publishedAt)?.getTime() ?? 0;
          return applyDirection(compareAsc(ta, tb), sortDirection);
        }
      }
    });
    return list;
  }, [lists, sortKey, sortDirection]);

  if (isLoading) return <Loading message="Loading purchase lists..." />;
  if (error) return <Typography color="error">Failed to load purchase lists</Typography>;

  return (
    <Box>
      <Box display="flex" alignItems="center" gap={1} mb={1}>
        <ShoppingBag color="primary" />
        <Typography variant="h4">Purchase lists</Typography>
      </Box>
      <Box display="flex" justifyContent="space-between" alignItems="flex-start" mb={2}>
        <Typography variant="body2" color="text.secondary" sx={{ maxWidth: 720 }}>
          Auto-published daily at 12:00 and 15:00 IST from today&apos;s picked up orders.
          Each run uses net remaining need (already-found quantities are excluded).
        </Typography>
        <Button
          variant="contained"
          size="small"
          startIcon={<Refresh />}
          disabled={runningNow}
          onClick={() => void handleRunNow()}
          sx={{ flexShrink: 0, ml: 2 }}
        >
          {runningNow ? 'Running…' : 'Run purchase job now'}
        </Button>
      </Box>

      <LivePurchaseActivity />

      <TableContainer component={Paper}>
        <Table size="small">
          <TableHead>
            <TableRow>
              <SortableTableHeadCell
                columnId="fromDate"
                label="Date range"
                sortKey={sortKey}
                sortDirection={sortDirection}
                onRequestSort={requestSort}
              />
              <SortableTableHeadCell
                columnId="status"
                label="Status"
                sortKey={sortKey}
                sortDirection={sortDirection}
                onRequestSort={requestSort}
              />
              <SortableTableHeadCell
                columnId="itemCount"
                label="Items"
                sortKey={sortKey}
                sortDirection={sortDirection}
                onRequestSort={requestSort}
              />
              <SortableTableHeadCell
                columnId="publishedAt"
                label="Published / Confirmed"
                sortKey={sortKey}
                sortDirection={sortDirection}
                onRequestSort={requestSort}
              />
              <TableCell align="right">Actions</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {sorted.length === 0 ? (
              <TableRow>
                <TableCell colSpan={5} align="center">
                  <Typography color="text.secondary" sx={{ py: 3 }}>
                    No purchase lists yet. Publish one from Orders → Product Summary.
                  </Typography>
                </TableCell>
              </TableRow>
            ) : (
              sorted.map((row) => {
                const published = toDate(row.publishedAt);
                const confirmed = toDate(row.confirmedAt);
                return (
                  <TableRow key={row.id} hover>
                    <TableCell>
                      {row.fromDate} → {row.toDate}
                      {row.source ? (
                        <Typography variant="caption" display="block" color="text.secondary">
                          {row.source}
                        </Typography>
                      ) : null}
                    </TableCell>
                    <TableCell>
                      <Chip size="small" label={row.status} color={statusColor(row.status)} />
                    </TableCell>
                    <TableCell>{row.itemCount ?? '—'}</TableCell>
                    <TableCell>
                      {published ? format(published, 'dd MMM yyyy HH:mm') : '—'}
                      {confirmed ? (
                        <Typography variant="caption" display="block" color="text.secondary">
                          Confirmed {format(confirmed, 'dd MMM yyyy HH:mm')}
                        </Typography>
                      ) : null}
                    </TableCell>
                    <TableCell align="right">
                      <Button
                        size="small"
                        startIcon={<FileDownload />}
                        disabled={exportingId === row.id}
                        onClick={() => void downloadSummary(row)}
                      >
                        {exportingId === row.id ? 'Exporting…' : 'Summary'}
                      </Button>
                      <IconButton
                        size="small"
                        color="primary"
                        aria-label="View"
                        onClick={() => setDetailList(row)}
                      >
                        <Visibility />
                      </IconButton>
                    </TableCell>
                  </TableRow>
                );
              })
            )}
          </TableBody>
        </Table>
      </TableContainer>

      <PurchaseListDetailDialog
        list={detailList}
        onClose={() => setDetailList(null)}
      />
    </Box>
  );
};

const ADD_VENDOR_ID = '__add_vendor__';

const LivePurchaseActivity: React.FC = () => {
  const { alert } = useAppDialog();
  const vendorsQuery = useVendors();
  const [lists, setLists] = useState<PurchaseList[]>([]);
  const [listId, setListId] = useState('');
  const [items, setItems] = useState<PurchaseListItem[]>([]);
  const [ready, setReady] = useState(false);
  const [assigningId, setAssigningId] = useState('');
  const [vendorPick, setVendorPick] = useState<Record<string, Vendor | null>>({});
  const [addVendorOpen, setAddVendorOpen] = useState(false);
  const [pendingItemId, setPendingItemId] = useState('');

  useEffect(() => {
    return subscribeOpenPurchaseLists(
      (open) => {
        setLists(open);
        setListId((prev) => (prev && open.some((list) => list.id === prev) ? prev : open[0]?.id || ''));
        setReady(true);
      },
      () => setReady(true)
    );
  }, []);

  useEffect(() => {
    if (!listId) {
      setItems([]);
      return;
    }
    return subscribePurchaseListItems(listId, setItems);
  }, [listId]);

  const vendors = (vendorsQuery.data || []).filter((vendor) => vendor.isActive !== false);
  const vendorOptions = useMemo(
    () => [{ id: ADD_VENDOR_ID, vendorName: '+ Add vendor' } as Vendor, ...vendors],
    [vendors]
  );
  const active = lists.find((list) => list.id === listId) || null;
  const remaining = items.filter(itemIsRemaining);
  const buying = items.filter((item) => itemRemainingNeed(item) > 0 && !itemIsRemaining(item));
  const found = items.reduce((sum, item) => sum + Math.max(0, Math.floor(item.foundQty || 0)), 0);
  const need = items.reduce((sum, item) => sum + Math.max(0, Math.floor(item.totalQty || 0)), 0);
  const recent = [...items]
    .filter((item) => (item.vendorAttempts || []).length > 0 || item.foundQty != null)
    .sort((a, b) => (b.vendorAttempts?.length || 0) - (a.vendorAttempts?.length || 0))
    .slice(0, 12);

  const assign = async (item: PurchaseListItem) => {
    const vendor = vendorPick[item.id];
    if (!listId || !vendor || vendor.id === ADD_VENDOR_ID) {
      await alert('Choose a vendor for this remaining item.', { severity: 'warning' });
      return;
    }
    setAssigningId(item.id);
    try {
      await assignRemainingItemVendor(listId, item, { id: vendor.id, vendorName: vendor.vendorName });
      setVendorPick((prev) => ({ ...prev, [item.id]: null }));
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Could not assign vendor';
      await alert(message, { severity: 'error' });
    } finally {
      setAssigningId('');
    }
  };

  return (
    <Paper sx={{ p: 2, mb: 2 }}>
      <Box display="flex" alignItems="center" gap={1} mb={1} flexWrap="wrap">
        <Chip size="small" color="success" label="Live" />
        <Typography variant="h6">Purchase activity</Typography>
        {lists.length > 1 ? (
          <TextField
            select
            size="small"
            label="Open list"
            value={listId}
            onChange={(event) => setListId(event.target.value)}
            sx={{ minWidth: 220 }}
            SelectProps={{ native: true }}
          >
            {lists.map((list) => (
              <option key={list.id} value={list.id}>
                {list.fromDate} → {list.toDate}
              </option>
            ))}
          </TextField>
        ) : null}
      </Box>
      {!ready ? <LinearProgress /> : null}
      {ready && !active ? (
        <Typography color="text.secondary">No open purchase list.</Typography>
      ) : null}
      {active ? (
        <>
          <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
            {active.fromDate} → {active.toDate} · {found}/{need} found · {buying.length} with a vendor ·{' '}
            {remaining.length} remaining
          </Typography>
          <Typography variant="subtitle2" sx={{ mt: 1 }}>
            Remaining
          </Typography>
          {remaining.length === 0 ? (
            <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
              No leftover items.
            </Typography>
          ) : (
            <Table size="small" sx={{ mb: 2 }}>
              <TableHead>
                <TableRow>
                  <TableCell>Medicine</TableCell>
                  <TableCell align="right">Left</TableCell>
                  <TableCell>Tried</TableCell>
                  <TableCell>Assign vendor</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {remaining.map((item) => (
                  <TableRow key={item.id}>
                    <TableCell>
                      {item.medicineName}
                      <Typography variant="caption" display="block" color="text.secondary">
                        {item.manufacturer}
                      </Typography>
                    </TableCell>
                    <TableCell align="right">{itemRemainingNeed(item)}</TableCell>
                    <TableCell>
                      {(item.vendorAttempts || []).map((attempt) => attempt.vendorName).join(' → ') || '—'}
                    </TableCell>
                    <TableCell>
                      <Box display="flex" gap={1} alignItems="center">
                        <Autocomplete
                          size="small"
                          sx={{ minWidth: 220 }}
                          options={vendorOptions}
                          value={vendorPick[item.id] || null}
                          getOptionLabel={(option) => option.vendorName || ''}
                          isOptionEqualToValue={(option, value) => option.id === value.id}
                          onChange={(_, value) => {
                            if (value?.id === ADD_VENDOR_ID) {
                              setPendingItemId(item.id);
                              setAddVendorOpen(true);
                              return;
                            }
                            setVendorPick((prev) => ({ ...prev, [item.id]: value }));
                          }}
                          renderInput={(params) => <TextField {...params} placeholder="Vendor" />}
                        />
                        <Button
                          size="small"
                          variant="contained"
                          disabled={assigningId === item.id}
                          onClick={() => void assign(item)}
                        >
                          {assigningId === item.id ? 'Saving…' : 'Assign'}
                        </Button>
                      </Box>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
          <Typography variant="subtitle2">Latest activity</Typography>
          {recent.length === 0 ? (
            <Typography variant="body2" color="text.secondary">
              No purchase updates yet.
            </Typography>
          ) : (
            <Table size="small">
              <TableHead>
                <TableRow>
                  <TableCell>Medicine</TableCell>
                  <TableCell>Vendor</TableCell>
                  <TableCell align="right">Found</TableCell>
                  <TableCell align="right">Left</TableCell>
                  <TableCell>Status</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {recent.map((item) => {
                  const last = (item.vendorAttempts || [])[item.vendorAttempts!.length - 1];
                  return (
                    <TableRow key={item.id}>
                      <TableCell>{item.medicineName}</TableCell>
                      <TableCell>{item.assignedVendorName || last?.vendorName || '—'}</TableCell>
                      <TableCell align="right">{item.foundQty ?? 0}</TableCell>
                      <TableCell align="right">{itemRemainingNeed(item)}</TableCell>
                      <TableCell>
                        <Chip size="small" label={itemIsRemaining(item) ? 'remaining' : item.status} />
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          )}
        </>
      ) : null}
      <VendorFormDialog
        open={addVendorOpen}
        onClose={() => {
          setAddVendorOpen(false);
          setPendingItemId('');
        }}
        onCreated={(vendor) => {
          if (pendingItemId) {
            setVendorPick((prev) => ({ ...prev, [pendingItemId]: vendor }));
          }
          setPendingItemId('');
        }}
      />
    </Paper>
  );
};

const PurchaseListDetailDialog: React.FC<{
  list: PurchaseList | null;
  onClose: () => void;
}> = ({ list, onClose }) => {
  const { alert } = useAppDialog();
  const [exporting, setExporting] = useState(false);
  const open = Boolean(list);
  const [items, setItems] = useState<PurchaseListItem[]>([]);
  const [isLoading, setIsLoading] = useState(false);

  useEffect(() => {
    if (!open || !list?.id) {
      setItems([]);
      return;
    }
    setIsLoading(true);
    return subscribePurchaseListItems(list.id, (next) => {
      setItems(next);
      setIsLoading(false);
    });
  }, [open, list?.id]);

  const summary = useMemo(() => {
    const rows = items || [];
    let need = 0;
    let found = 0;
    const byStatus = { pending: 0, found: 0, partial: 0, not_found: 0 };
    for (const item of rows) {
      need += item.totalQty || 0;
      found += item.foundQty ?? 0;
      const s = item.status || 'pending';
      if (s in byStatus) byStatus[s as keyof typeof byStatus] += 1;
    }
    return { need, found, byStatus, count: rows.length };
  }, [items]);

  const grouped = useMemo(() => {
    const map = new Map<string, PurchaseListItem[]>();
    for (const item of [...(items || [])].sort((a, b) => {
      const m = (a.manufacturer || '').localeCompare(b.manufacturer || '');
      if (m !== 0) return m;
      return (a.medicineName || '').localeCompare(b.medicineName || '');
    })) {
      const key = item.manufacturer || 'N/A';
      const arr = map.get(key) || [];
      arr.push(item);
      map.set(key, arr);
    }
    return Array.from(map.entries());
  }, [items]);

  const downloadSummary = async () => {
    if (!list) return;
    setExporting(true);
    try {
      await exportPurchaseListSummary(list, items || []);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Could not download this purchase list';
      await alert(message, { severity: 'error' });
    } finally {
      setExporting(false);
    }
  };

  return (
    <Dialog open={open} onClose={onClose} maxWidth="lg" fullWidth>
      <DialogTitle>
        Purchase list {list ? `${list.fromDate} → ${list.toDate}` : ''}
      </DialogTitle>
      <DialogContent dividers>
        {list ? (
          <Box sx={{ mb: 2 }}>
            <Chip size="small" label={list.status} color={statusColor(list.status)} sx={{ mr: 1 }} />
            <Typography variant="body2" color="text.secondary" component="span">
              {summary.count} lines · {summary.found}/{summary.need} strips found · Found{' '}
              {summary.byStatus.found} · Partial {summary.byStatus.partial} · Not found{' '}
              {summary.byStatus.not_found}
            </Typography>
            {list.invoiceFileUrl ? (
              <Box mt={1}>
                <MuiLink href={list.invoiceFileUrl} target="_blank" rel="noopener noreferrer">
                  View attached invoice
                  {list.invoiceFileName ? ` (${list.invoiceFileName})` : ''}{' '}
                  <OpenInNew sx={{ fontSize: 14, verticalAlign: 'middle' }} />
                </MuiLink>
              </Box>
            ) : (
              <Typography variant="body2" color="text.secondary" sx={{ mt: 1 }}>
                No invoice attached
              </Typography>
            )}
          </Box>
        ) : null}

        {isLoading ? <LinearProgress /> : null}

        {grouped.map(([manufacturer, rows]) => (
          <Box key={manufacturer} sx={{ mb: 2 }}>
            <Typography variant="subtitle2" color="primary" sx={{ mb: 0.5 }}>
              {manufacturer}
            </Typography>
            <TableContainer>
              <Table size="small">
                <TableHead>
                  <TableRow>
                    <TableCell>Medicine</TableCell>
                    <TableCell>Live stock</TableCell>
                    <TableCell align="right">Need</TableCell>
                    <TableCell align="right">Found</TableCell>
                    <TableCell>Status</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {rows.map((item) => (
                    <TableRow key={item.id}>
                      <TableCell>{item.medicineName}</TableCell>
                      <TableCell>
                        {(item.deals || []).length === 0 ? (
                          '—'
                        ) : (
                          (item.deals || []).map((deal) => (
                            <Typography key={deal.priority} variant="caption" display="block">
                              {deal.priority} {deal.vendorName}
                              {item.assignedVendorName && item.assignedVendorName === deal.vendorName
                                ? ' · current'
                                : ''}
                              {deal.preference ? ` · pref ${deal.preference}` : ''}
                              {deal.effectiveRate != null ? ` · ₹${deal.effectiveRate}` : ''}
                              {deal.scheme ? ` · ${deal.scheme}` : ''} · qty {deal.stockQty}
                              {deal.coversNeed ? '' : ' (short)'}
                            </Typography>
                          ))
                        )}
                      </TableCell>
                      <TableCell align="right">{item.totalQty}</TableCell>
                      <TableCell align="right">{item.foundQty ?? '—'}</TableCell>
                      <TableCell>
                        <Chip size="small" label={item.status} color={statusColor(item.status)} />
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </TableContainer>
          </Box>
        ))}
      </DialogContent>
      <DialogActions>
        <Button
          startIcon={<FileDownload />}
          disabled={exporting || isLoading || !(items || []).length}
          onClick={() => void downloadSummary()}
        >
          {exporting ? 'Exporting…' : 'Summary'}
        </Button>
        <Button onClick={onClose}>Close</Button>
      </DialogActions>
    </Dialog>
  );
};
