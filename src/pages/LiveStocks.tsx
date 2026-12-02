import React, { useEffect, useMemo, useState } from 'react';
import {
  Autocomplete,
  Box,
  Button,
  Paper,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  TextField,
  Typography,
  Chip,
  LinearProgress,
} from '@mui/material';
import { Add, UploadFile } from '@mui/icons-material';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { getAllVendors, saveLiveStockPreferences } from '../services/vendors';
import { preferenceSortKey } from '../utils/vendorLastPurchase';
import {
  deleteLiveStockUpload,
  searchLiveStockOffers,
  listLiveStockUploads,
  uploadLiveStockFile,
  type LiveStockUpload,
} from '../services/liveStock';
import { useAppDialog } from '../context/AppDialogProvider';
import { Loading } from '../components/Loading';
import { VendorFormDialog } from '../components/VendorFormDialog';

function statusColor(status: string): 'default' | 'success' | 'warning' | 'error' | 'info' {
  if (status === 'ready') return 'success';
  if (status === 'failed') return 'error';
  if (status === 'extracting' || status === 'uploaded' || status === 'queued' || status === 'writing') return 'info';
  return 'default';
}

export const LiveStocksPage: React.FC = () => {
  const { alert, confirm } = useAppDialog();
  const queryClient = useQueryClient();
  const [vendorId, setVendorId] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState('');
  const [deletingId, setDeletingId] = useState('');
  const [selected, setSelected] = useState<LiveStockUpload | null>(null);
  const [filter, setFilter] = useState('');
  const [debouncedFilter, setDebouncedFilter] = useState('');
  const [addVendorOpen, setAddVendorOpen] = useState(false);
  const [preferenceDraft, setPreferenceDraft] = useState<Record<string, string>>({});
  const [preferenceEditing, setPreferenceEditing] = useState(false);
  const [savingPreferences, setSavingPreferences] = useState(false);

  const vendorsQuery = useQuery({ queryKey: ['vendors'], queryFn: getAllVendors });
  const uploadsQuery = useQuery({ queryKey: ['liveStockUploads'], queryFn: listLiveStockUploads });
  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedFilter(filter.trim()), 300);
    return () => window.clearTimeout(timer);
  }, [filter]);

  const offersQuery = useQuery({
    queryKey: ['liveStockOffers', selected?.id, debouncedFilter],
    queryFn: () => searchLiveStockOffers(selected!.id, debouncedFilter),
    enabled: Boolean(selected?.id) && selected?.status === 'ready',
  });

  const vendors = useMemo(
    () =>
      (vendorsQuery.data || [])
        .filter((vendor) => vendor.isActive !== false)
        .sort((a, b) =>
          (a.vendorName || '').localeCompare(b.vendorName || '', undefined, { sensitivity: 'base' })
        ),
    [vendorsQuery.data]
  );
  const uploads = useMemo(
    () =>
      [...(uploadsQuery.data || [])].sort((a, b) => {
        const byName = (a.vendorName || '').localeCompare(b.vendorName || '', undefined, {
          sensitivity: 'base',
        });
        if (byName !== 0) return byName;
        return (a.fileName || '').localeCompare(b.fileName || '', undefined, { sensitivity: 'base' });
      }),
    [uploadsQuery.data]
  );
  const preferenceRows = useMemo(() => {
    const byId = new Map<string, { vendorId: string; vendorName: string; saved: number | null }>();
    for (const upload of uploadsQuery.data || []) {
      if (!upload.vendorId || byId.has(upload.vendorId)) continue;
      const vendor = (vendorsQuery.data || []).find((item) => item.id === upload.vendorId);
      const saved = vendor?.liveStockPreference;
      byId.set(upload.vendorId, {
        vendorId: upload.vendorId,
        vendorName: vendor?.vendorName || upload.vendorName,
        saved: saved != null && saved >= 1 ? Math.floor(saved) : null,
      });
    }
    for (const vendor of vendorsQuery.data || []) {
      if (byId.has(vendor.id) || vendor.liveStockPreference == null || vendor.liveStockPreference < 1) continue;
      byId.set(vendor.id, {
        vendorId: vendor.id,
        vendorName: vendor.vendorName,
        saved: Math.floor(vendor.liveStockPreference),
      });
    }
    return [...byId.values()].sort((a, b) => {
      const rank = preferenceSortKey(a.saved) - preferenceSortKey(b.saved);
      if (rank !== 0) return rank;
      return a.vendorName.localeCompare(b.vendorName);
    });
  }, [uploadsQuery.data, vendorsQuery.data]);
  const preferenceSignature = preferenceRows.map((row) => `${row.vendorId}:${row.saved ?? ''}`).join('|');

  useEffect(() => {
    if (preferenceEditing) return;
    const next: Record<string, string> = {};
    for (const row of preferenceRows) next[row.vendorId] = row.saved != null ? String(row.saved) : '';
    setPreferenceDraft(next);
  }, [preferenceSignature, preferenceEditing, preferenceRows]);
  const selectedVendor = vendors.find((vendor) => vendor.id === vendorId) || null;

  const visibleOffers = offersQuery.data?.offers || [];
  const foundOffers = offersQuery.data?.found ?? visibleOffers.length;

  const loadFile = async () => {
    const vendor = vendors.find((item) => item.id === vendorId);
    if (!vendor) {
      await alert('Choose the vendor this stock file belongs to.', { severity: 'warning' });
      return;
    }
    if (!file) {
      await alert('Choose a CSV, Excel, or PDF file.', { severity: 'warning' });
      return;
    }
    setBusy(true);
    setProgress('Reading the file…');
    try {
      const result = await uploadLiveStockFile(
        {
          vendorId: vendor.id,
          vendorName: vendor.vendorName,
          file,
        },
        (message) => {
          setProgress(message);
          void queryClient.invalidateQueries({ queryKey: ['liveStockUploads'] });
        }
      );
      setFile(null);
      await queryClient.invalidateQueries({ queryKey: ['liveStockUploads'] });
      await alert(result.message || `Loaded ${result.rowCount} rows.`, { severity: 'success' });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Could not load this stock file';
      await alert(message, { severity: 'error' });
    } finally {
      setBusy(false);
      setProgress('');
    }
  };

  const removeUpload = async (upload: LiveStockUpload) => {
    const ok = await confirm(
      `Delete ${upload.vendorName}'s stock file ${upload.fileName}? Products from this file are removed from live stock. A newer file for the same vendor is kept.`,
      { title: 'Delete stock list', confirmLabel: 'Delete', destructive: true }
    );
    if (!ok) return;
    setDeletingId(upload.id);
    try {
      await deleteLiveStockUpload(upload.id);
      if (selected?.id === upload.id) setSelected(null);
      await queryClient.invalidateQueries({ queryKey: ['liveStockUploads'] });
      await queryClient.invalidateQueries({ queryKey: ['liveStockOffers', upload.id] });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Could not delete this stock list';
      await alert(message, { severity: 'error' });
    } finally {
      setDeletingId('');
    }
  };

  const savePreferences = async () => {
    const used = new Map<number, string>();
    const updates: Array<{ vendorId: string; preference: number | null }> = [];
    for (const row of preferenceRows) {
      const raw = (preferenceDraft[row.vendorId] ?? '').trim();
      let next: number | null = null;
      if (raw) {
        if (!/^\d+$/.test(raw) || Number(raw) < 1) {
          await alert(`${row.vendorName}: enter a whole number from 1 upward, or leave the rank blank.`, {
            severity: 'warning',
          });
          return;
        }
        next = Number(raw);
        const other = used.get(next);
        if (other) {
          await alert(`Preference ${next} is assigned to both ${other} and ${row.vendorName}. Each number can belong to only one vendor.`, {
            severity: 'warning',
          });
          return;
        }
        used.set(next, row.vendorName);
      }
      if (next !== row.saved) updates.push({ vendorId: row.vendorId, preference: next });
    }
    if (updates.length === 0) {
      setPreferenceEditing(false);
      await alert('Purchase preference is already saved.', { severity: 'info' });
      return;
    }
    setSavingPreferences(true);
    try {
      await saveLiveStockPreferences(updates);
      await queryClient.invalidateQueries({ queryKey: ['vendors'] });
      setPreferenceEditing(false);
      await alert('Purchase preference saved. New purchase lists and summaries use this order.', {
        severity: 'success',
      });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Could not save purchase preference';
      await alert(message, { severity: 'error' });
    } finally {
      setSavingPreferences(false);
    }
  };

  if (vendorsQuery.isLoading || uploadsQuery.isLoading) return <Loading message="Loading live stock..." />;

  return (
    <Box>
      <Typography variant="h5" sx={{ mb: 1 }}>
        Live stock
      </Typography>
      <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
        Upload each vendor&apos;s stock file. The latest file replaces that vendor&apos;s previous
        stock. P1 is the lowest preference number whose file lists the product. Vendors
        with no preference follow, ranked by discount, then by stock quantity.
      </Typography>

      <Paper sx={{ p: 2, mb: 2 }}>
        <Box sx={{ display: 'flex', gap: 2, flexWrap: 'wrap', alignItems: 'center' }}>
          <Autocomplete
            options={vendors}
            size="small"
            sx={{ minWidth: 280 }}
            getOptionLabel={(option) => option.vendorName || ''}
            value={selectedVendor}
            onChange={(_, value) => setVendorId(value?.id || '')}
            isOptionEqualToValue={(option, value) => option.id === value.id}
            renderInput={(params) => (
              <TextField {...params} label="Vendor" placeholder="Search vendor" />
            )}
          />
          <Button variant="outlined" startIcon={<Add />} onClick={() => setAddVendorOpen(true)}>
            Add vendor
          </Button>
          <Button variant="outlined" component="label" startIcon={<UploadFile />}>
            {file ? file.name : 'CSV, Excel, or PDF'}
            <input
              hidden
              type="file"
              accept=".csv,.xlsx,.xls,.pdf,text/csv,application/pdf"
              onChange={(event) => setFile(event.target.files?.[0] || null)}
            />
          </Button>
          <Button variant="contained" disabled={busy} onClick={() => void loadFile()}>
            {busy ? 'Reading file…' : 'Load stock'}
          </Button>
        </Box>
        {busy ? <LinearProgress sx={{ mt: 2 }} /> : null}
        {progress ? (
          <Typography variant="body2" color="text.secondary" sx={{ mt: 1 }}>
            {progress}
          </Typography>
        ) : null}
      </Paper>

      <Paper sx={{ mb: 2 }}>
        <Box sx={{ display: 'flex', justifyContent: 'flex-end', px: 2, pt: 1.5, pb: 1 }}>
          <Button
            variant="contained"
            disabled={savingPreferences || uploads.length === 0}
            onClick={() => void savePreferences()}
          >
            {savingPreferences ? 'Saving…' : 'Save preference'}
          </Button>
        </Box>
        <TableContainer>
          <Table size="small">
            <TableHead>
              <TableRow>
                <TableCell>Vendor</TableCell>
                <TableCell>Preference</TableCell>
                <TableCell>File</TableCell>
                <TableCell>Rows</TableCell>
                <TableCell>Status</TableCell>
                <TableCell />
              </TableRow>
            </TableHead>
            <TableBody>
              {uploads.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={6}>No stock files loaded yet.</TableCell>
                </TableRow>
              ) : (
                uploads.map((upload) => (
                  <TableRow key={upload.id} selected={selected?.id === upload.id} hover>
                    <TableCell>{upload.vendorName}</TableCell>
                    <TableCell>
                      <TextField
                        size="small"
                        type="number"
                        value={preferenceDraft[upload.vendorId] ?? ''}
                        placeholder="—"
                        inputProps={{ min: 1, step: 1, 'aria-label': `Preference for ${upload.vendorName}` }}
                        onChange={(event) => {
                          const value = event.target.value;
                          setPreferenceEditing(true);
                          setPreferenceDraft((prev) => ({ ...prev, [upload.vendorId]: value }));
                        }}
                        sx={{ width: 88 }}
                      />
                    </TableCell>
                    <TableCell>{upload.fileName}</TableCell>
                    <TableCell>{upload.rowCount ?? '—'}</TableCell>
                    <TableCell>
                      <Chip size="small" label={upload.status} color={statusColor(upload.status)} />
                      {upload.error ? (
                        <Typography variant="caption" display="block" color="error">
                          {upload.error}
                        </Typography>
                      ) : null}
                    </TableCell>
                    <TableCell align="right">
                      <Button size="small" onClick={() => setSelected(upload)} disabled={upload.status !== 'ready'}>
                        View
                      </Button>
                      <Button
                        size="small"
                        color="error"
                        sx={{ ml: 1 }}
                        disabled={Boolean(deletingId)}
                        onClick={() => void removeUpload(upload)}
                      >
                        {deletingId === upload.id ? 'Deleting…' : 'Delete'}
                      </Button>
                    </TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </TableContainer>
      </Paper>

      {selected ? (
        <Paper sx={{ p: 2 }}>
          <Box sx={{ display: 'flex', justifyContent: 'space-between', gap: 2, mb: 1 }}>
            <Typography variant="subtitle1">
              {selected.vendorName} · {selected.fileName}
            </Typography>
            <TextField
              size="small"
              label="Find product"
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
            />
          </Box>
          {offersQuery.isLoading || offersQuery.isFetching ? <LinearProgress sx={{ mb: 1 }} /> : null}
          {offersQuery.isError ? (
            <Typography color="error" variant="body2" sx={{ mb: 1 }}>
              {offersQuery.error instanceof Error
                ? offersQuery.error.message
                : 'Could not load products for this file.'}
            </Typography>
          ) : null}
          <TableContainer>
            <Table size="small">
              <TableHead>
                <TableRow>
                  <TableCell>Product</TableCell>
                  <TableCell>Pack</TableCell>
                  <TableCell align="right">Stock</TableCell>
                  <TableCell align="right">Rate</TableCell>
                  <TableCell>Scheme</TableCell>
                  <TableCell align="right">Effective</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {!offersQuery.isLoading && !offersQuery.isError && visibleOffers.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={6}>No products found in this file.</TableCell>
                  </TableRow>
                ) : null}
                {visibleOffers.map((row) => (
                  <TableRow key={row.id}>
                    <TableCell>
                      {row.productName}
                      {row.manufacturer ? (
                        <Typography variant="caption" display="block" color="text.secondary">
                          {row.manufacturer}
                        </Typography>
                      ) : null}
                    </TableCell>
                    <TableCell>{row.pack || '—'}</TableCell>
                    <TableCell align="right">{row.stockQty}</TableCell>
                    <TableCell align="right">{row.rate ?? '—'}</TableCell>
                    <TableCell>{row.scheme || '—'}</TableCell>
                    <TableCell align="right">{row.effectiveRate ?? '—'}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TableContainer>
          {foundOffers > visibleOffers.length ? (
            <Typography variant="caption" color="text.secondary">
              Showing {visibleOffers.length} of {foundOffers}. Type more of the product name to narrow the list.
            </Typography>
          ) : null}
        </Paper>
      ) : null}

      <VendorFormDialog
        open={addVendorOpen}
        onClose={() => setAddVendorOpen(false)}
        onCreated={(vendor) => setVendorId(vendor.id)}
      />
    </Box>
  );
};
