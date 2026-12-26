import React, { useEffect, useMemo, useState } from 'react';
import {
  Autocomplete,
  Box,
  Button,
  Checkbox,
  FormControlLabel,
  Paper,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  TextField,
  Typography,
} from '@mui/material';
import { Download, Publish, Search } from '@mui/icons-material';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Loading } from '../components/Loading';
import { IstDateTimeField } from '../components/IstDateTimeField';
import { SellingFirmFilterField } from '../components/SellingFirmField';
import { VendorFormDialog } from '../components/VendorFormDialog';
import { useAppDialog } from '../context/AppDialogProvider';
import { useVendors } from '../hooks/useVendors';
import { matchesSellingFirmFilter } from '../constants/sellingFirms';
import { getOrdersInRange, markOrdersPickedUp } from '../services/orders';
import { submitProductSummaryVendorPlan } from '../services/productSummaryPlan';
import {
  buildPendingOrdersProductSummaryRows,
  exportProductSummaryRows,
  type ProductSummaryRow,
  type ProductSummaryVendorSlot,
} from '../utils/export';
import {
  getDefaultNoonToNoonRangeIST,
  parseIstDateTimeLocal,
} from '../utils/dateTime';
import type { Vendor } from '../types';
import { auth } from '../services/firebase';

const ADD_VENDOR_ID = '__add_vendor__';
const PRIORITIES = ['P1', 'P2', 'P3', 'P4', 'P5'] as const;

type SlotMap = Record<string, ProductSummaryVendorSlot[]>;

function emptySlots(): ProductSummaryVendorSlot[] {
  return PRIORITIES.map(() => ({ vendorId: '', vendorName: '' }));
}

function slotsFromSuggestions(
  names: string[],
  vendors: Vendor[]
): ProductSummaryVendorSlot[] {
  const slots = emptySlots();
  names.slice(0, 5).forEach((name, index) => {
    const match = vendors.find(
      (vendor) => vendor.vendorName.trim().toLowerCase() === name.trim().toLowerCase()
    );
    slots[index] = { vendorId: match?.id || '', vendorName: name };
  });
  return slots;
}

export const ProductSummaryPage: React.FC = () => {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const { alert } = useAppDialog();
  const vendorsQuery = useVendors();
  const defaultRange = getDefaultNoonToNoonRangeIST();
  const [fromDateTime, setFromDateTime] = useState(defaultRange.fromDateTime);
  const [toDateTime, setToDateTime] = useState(defaultRange.toDateTime);
  const [firmFilter, setFirmFilter] = useState(searchParams.get('firm') || 'All');
  const [includePickedUp, setIncludePickedUp] = useState(true);
  const [markPickedUp, setMarkPickedUp] = useState(true);
  const [search, setSearch] = useState('');
  const [rows, setRows] = useState<ProductSummaryRow[]>([]);
  const [slots, setSlots] = useState<SlotMap>({});
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [addVendorOpen, setAddVendorOpen] = useState(false);
  const [pendingSlot, setPendingSlot] = useState<{ key: string; index: number } | null>(null);
  const [loadedOrders, setLoadedOrders] = useState<Awaited<ReturnType<typeof getOrdersInRange>>>([]);

  const vendors = vendorsQuery.data || [];
  const vendorOptions = useMemo(
    () => [
      { id: ADD_VENDOR_ID, vendorName: '+ Add vendor' } as Vendor,
      ...vendors.filter((vendor) => vendor.isActive !== false),
    ],
    [vendors]
  );

  const loadRows = async () => {
    const startMs = parseIstDateTimeLocal(fromDateTime);
    const endMs = parseIstDateTimeLocal(toDateTime);
    if (startMs == null || endMs == null) {
      await alert('Please enter valid From and To date & time', { severity: 'warning' });
      return;
    }
    if (startMs >= endMs) {
      await alert('From must be before To', { severity: 'warning' });
      return;
    }
    setLoading(true);
    try {
      const ordersInRange = await getOrdersInRange(startMs, endMs);
      const pendingInRange = ordersInRange.filter(
        (order) => order.status === 'Pending' && matchesSellingFirmFilter(order.sellingFirmId, firmFilter)
      );
      const pickedUpInRange = ordersInRange.filter(
        (order) => order.status === 'Picked up' && matchesSellingFirmFilter(order.sellingFirmId, firmFilter)
      );
      const exportOrders = includePickedUp ? [...pendingInRange, ...pickedUpInRange] : pendingInRange;
      setLoadedOrders(exportOrders);
      if (exportOrders.length === 0) {
        setRows([]);
        setSlots({});
        await alert(
          includePickedUp
            ? 'No pending or picked up orders found in the selected date & time range'
            : 'No pending orders found in the selected date & time range',
          { severity: 'warning' }
        );
        return;
      }
      const nextRows = await buildPendingOrdersProductSummaryRows(exportOrders);
      const nextSlots: SlotMap = {};
      for (const row of nextRows) {
        nextSlots[row.key] = slotsFromSuggestions(row.suggestedVendorNames, vendors);
      }
      setRows(nextRows);
      setSlots(nextSlots);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Could not load product summary';
      await alert(message, { severity: 'error' });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadRows();
    // Load once on first open with the default noon-to-noon range.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (vendors.length === 0 || rows.length === 0) return;
    setSlots((prev) => {
      const next = { ...prev };
      for (const row of rows) {
        const current = next[row.key] || slotsFromSuggestions(row.suggestedVendorNames, vendors);
        next[row.key] = current.map((slot) => {
          if (slot.vendorId || !slot.vendorName) return slot;
          const match = vendors.find(
            (vendor) => vendor.vendorName.trim().toLowerCase() === slot.vendorName.trim().toLowerCase()
          );
          return match ? { vendorId: match.id, vendorName: match.vendorName } : slot;
        });
      }
      return next;
    });
  }, [vendors, rows]);

  const visibleRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter(
      (row) =>
        row.medicineName.toLowerCase().includes(q) ||
        row.manufacturer.toLowerCase().includes(q) ||
        row.productId.toLowerCase().includes(q)
    );
  }, [rows, search]);

  const setSlot = (key: string, index: number, vendor: ProductSummaryVendorSlot | null) => {
    setSlots((prev) => {
      const next = [...(prev[key] || emptySlots())];
      next[index] = vendor || { vendorId: '', vendorName: '' };
      return { ...prev, [key]: next };
    });
  };

  const handleDownload = async () => {
    if (loadedOrders.length === 0) return;
    setExporting(true);
    try {
      const fromStamp = fromDateTime.replace(/[-:T]/g, '');
      const toStamp = toDateTime.replace(/[-:T]/g, '');
      await exportProductSummaryRows(
        rows.map((row) => ({
          ...row,
          vendorNames: (slots[row.key] || emptySlots()).map((slot) => slot.vendorName.trim()),
        })),
        `pending-orders-product-summary-${fromStamp}-${toStamp}`
      );
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Could not download Excel';
      await alert(message, { severity: 'error' });
    } finally {
      setExporting(false);
    }
  };

  const handleSubmit = async () => {
    if (rows.length === 0) return;
    const uid = auth.currentUser?.uid;
    if (!uid) {
      await alert('Sign in required to submit the purchase plan', { severity: 'warning' });
      return;
    }
    const pendingIds = loadedOrders.filter((order) => order.status === 'Pending').map((order) => order.id);
    if (pendingIds.length > 0 && !markPickedUp) {
      await alert(
        'Purchase app shows picked up orders only. Turn on “Mark these pending orders as Picked up” to publish this summary.',
        { severity: 'warning' }
      );
      return;
    }
    setSubmitting(true);
    try {
      let marked = 0;
      if (markPickedUp && pendingIds.length > 0) {
        marked = await markOrdersPickedUp(pendingIds, uid);
      }
      const result = await submitProductSummaryVendorPlan({
        rows: rows.map((row) => ({
          ...row,
          vendors: (slots[row.key] || emptySlots()).filter((slot) => slot.vendorName.trim()),
        })),
        fromDate: fromDateTime.slice(0, 10),
        toDate: toDateTime.slice(0, 10),
        createdBy: uid,
      });
      await alert(
        `Published ${rows.length} products to the purchase app` +
          (result.created ? ` (${result.created} new lines)` : '') +
          (marked ? `. ${marked} pending order(s) marked as Picked up.` : '.'),
        { severity: 'success' }
      );
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Could not submit vendor plan';
      await alert(message, { severity: 'error' });
    } finally {
      setSubmitting(false);
    }
  };

  if (vendorsQuery.isLoading && rows.length === 0 && loading) {
    return <Loading message="Loading product summary..." />;
  }

  return (
    <Box>
      <Box display="flex" justifyContent="space-between" alignItems="flex-start" gap={2} mb={2}>
        <Box>
          <Typography variant="h4">Product summary</Typography>
          <Typography variant="body2" color="text.secondary">
            Review picked up and pending need, set P1 to P5 vendors, then submit to the purchase app.
          </Typography>
        </Box>
        <Button onClick={() => navigate('/orders')}>Back to orders</Button>
      </Box>

      <Paper sx={{ p: 2, mb: 2 }}>
        <Box display="flex" gap={2} flexWrap="wrap" alignItems="center">
          <IstDateTimeField label="From" value={fromDateTime} onChange={setFromDateTime} sx={{ width: 250 }} />
          <IstDateTimeField label="To" value={toDateTime} onChange={setToDateTime} sx={{ width: 250 }} />
          <SellingFirmFilterField value={firmFilter} onChange={setFirmFilter} />
          <Button variant="contained" onClick={() => void loadRows()} disabled={loading || submitting}>
            {loading ? 'Loading…' : 'Load'}
          </Button>
        </Box>
        <FormControlLabel
          sx={{ mt: 1, display: 'flex' }}
          control={
            <Checkbox
              checked={includePickedUp}
              onChange={(event) => setIncludePickedUp(event.target.checked)}
            />
          }
          label="Include items from orders already picked up"
        />
        <FormControlLabel
          sx={{ display: 'flex' }}
          control={
            <Checkbox checked={markPickedUp} onChange={(event) => setMarkPickedUp(event.target.checked)} />
          }
          label="Mark these pending orders as Picked up"
        />
      </Paper>

      <Box display="flex" gap={2} flexWrap="wrap" alignItems="center" mb={2}>
        <TextField
          size="small"
          placeholder="Search medicine"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          InputProps={{ startAdornment: <Search fontSize="small" sx={{ mr: 1 }} /> }}
          sx={{ minWidth: 260 }}
        />
        <Box sx={{ flexGrow: 1 }} />
        <Button
          variant="outlined"
          startIcon={<Download />}
          disabled={exporting || rows.length === 0}
          onClick={() => void handleDownload()}
        >
          {exporting ? 'Exporting…' : 'Download Excel'}
        </Button>
        <Button
          variant="contained"
          startIcon={<Publish />}
          disabled={submitting || rows.length === 0}
          onClick={() => void handleSubmit()}
        >
          {submitting ? 'Submitting…' : 'Submit to purchase app'}
        </Button>
      </Box>

      {loading ? <Loading message="Loading products..." /> : null}

      <TableContainer component={Paper}>
        <Table size="small" stickyHeader>
          <TableHead>
            <TableRow>
              <TableCell>Medicine</TableCell>
              <TableCell>Need</TableCell>
              <TableCell>Stock</TableCell>
              <TableCell>Last scheme</TableCell>
              <TableCell>Best discount vendor</TableCell>
              {PRIORITIES.map((priority) => (
                <TableCell key={priority} sx={{ minWidth: 180 }}>
                  {priority}
                </TableCell>
              ))}
            </TableRow>
          </TableHead>
          <TableBody>
            {visibleRows.length === 0 ? (
              <TableRow>
                <TableCell colSpan={10}>
                  <Typography color="text.secondary" sx={{ py: 2 }}>
                    No products in this range.
                  </Typography>
                </TableCell>
              </TableRow>
            ) : (
              visibleRows.map((row) => (
                <TableRow key={row.key} hover>
                  <TableCell>
                    <Typography variant="body2" fontWeight={600}>
                      {row.medicineName}
                    </Typography>
                    <Typography variant="caption" color="text.secondary">
                      {row.manufacturer} · {row.packaging}
                    </Typography>
                  </TableCell>
                  <TableCell>{row.totalQty}</TableCell>
                  <TableCell>{row.stock === '' ? '—' : row.stock}</TableCell>
                  <TableCell>{row.lastScheme}</TableCell>
                  <TableCell>{row.bestDiscountVendor}</TableCell>
                  {PRIORITIES.map((priority, index) => {
                    const current = slots[row.key]?.[index] || { vendorId: '', vendorName: '' };
                    const selected =
                      vendorOptions.find((vendor) => vendor.id && vendor.id === current.vendorId) ||
                      (current.vendorName
                        ? ({ id: current.vendorId, vendorName: current.vendorName } as Vendor)
                        : null);
                    return (
                      <TableCell key={priority}>
                        <Autocomplete
                          size="small"
                          options={vendorOptions}
                          value={selected}
                          getOptionLabel={(option) => option.vendorName || ''}
                          isOptionEqualToValue={(option, value) =>
                            option.id === value.id || option.vendorName === value.vendorName
                          }
                          onChange={(_, value) => {
                            if (value?.id === ADD_VENDOR_ID) {
                              setPendingSlot({ key: row.key, index });
                              setAddVendorOpen(true);
                              return;
                            }
                            if (
                              value &&
                              (slots[row.key] || []).some(
                                (slot, slotIndex) =>
                                  slotIndex !== index &&
                                  slot.vendorName &&
                                  slot.vendorName.toLowerCase() === value.vendorName.toLowerCase()
                              )
                            ) {
                              void alert(`${value.vendorName} is already selected on this product.`, {
                                severity: 'warning',
                              });
                              return;
                            }
                            setSlot(
                              row.key,
                              index,
                              value ? { vendorId: value.id || '', vendorName: value.vendorName } : null
                            );
                          }}
                          renderInput={(params) => <TextField {...params} placeholder={priority} />}
                        />
                      </TableCell>
                    );
                  })}
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </TableContainer>

      <VendorFormDialog
        open={addVendorOpen}
        onClose={() => {
          setAddVendorOpen(false);
          setPendingSlot(null);
        }}
        onCreated={(vendor) => {
          if (pendingSlot) {
            setSlot(pendingSlot.key, pendingSlot.index, {
              vendorId: vendor.id,
              vendorName: vendor.vendorName,
            });
          }
          setPendingSlot(null);
        }}
      />
    </Box>
  );
};
