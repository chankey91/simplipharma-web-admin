import React, { useEffect, useMemo, useState } from 'react';
import {
  Box,
  Typography,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  Paper,
  Button,
  IconButton,
  Dialog,
  DialogTitle,
  DialogContent,
  DialogActions,
  Chip,
  Tabs,
  Tab,
  TextField,
  Alert,
  Grid,
} from '@mui/material';
import {
  CheckCircle,
  Cancel,
  Visibility,
  Refresh,
  Payment,
} from '@mui/icons-material';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  getExpiryReturnRequests,
  approveExpiryReturnRequest,
  rejectExpiryReturnRequest,
  recordExpiryReturnPayment,
  listNonReturnableExpiryReturnItems,
  priceExpiryReturnItems,
  ExpiryReturnRequest,
  ExpiryReturnStatus,
} from '../services/expiryReturns';
import {
  EXPIRY_RETURN_DISCOUNT_PERCENT,
  expiryReturnDiscountAmount,
  expiryReturnLinePricing,
} from '../utils/expiryReturnDiscount';
import { getMedicinesByIdsWithBatches } from '../services/inventory';
import type { Medicine, Order } from '../types';
import { Loading } from '../components/Loading';
import { format } from 'date-fns';
import { getTodayDateStringIST } from '../utils/dateTime';
import { useTableSort } from '../hooks/useTableSort';
import { SortableTableHeadCell } from '../components/SortableTableHeadCell';
import { applyDirection, compareAsc, toTimeMs } from '../utils/tableSort';
import { useAppDialog } from '../context/AppDialogProvider';
import { useNavigate } from 'react-router-dom';
import { getUserProfile } from '../services/firebase';
import { getOrderById } from '../services/orders';
import { formatOrderInvoiceLabel } from '../utils/orderDisplay';

const STATUS_OPTIONS: { value: ExpiryReturnStatus | 'all'; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'pending', label: 'Pending' },
  { value: 'approved', label: 'Approved' },
  { value: 'rejected', label: 'Rejected' },
  { value: 'paid', label: 'Paid' },
];

const PAYMENT_METHODS = ['Cash', 'Bank Transfer', 'Cheque', 'NEFT', 'UPI', 'Other'];

export const ExpiryReturnsPage: React.FC = () => {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [statusFilter, setStatusFilter] = useState<ExpiryReturnStatus | 'all'>('pending');
  const [selectedRequest, setSelectedRequest] = useState<ExpiryReturnRequest | null>(null);
  const [paymentDialogOpen, setPaymentDialogOpen] = useState(false);
  const [paymentRef, setPaymentRef] = useState('');
  const [paymentDate, setPaymentDate] = useState(getTodayDateStringIST());
  const [paymentMethod, setPaymentMethod] = useState('Bank Transfer');
  const [blockedItems, setBlockedItems] = useState<string[]>([]);
  const [salesOfficerName, setSalesOfficerName] = useState('');
  const [orderLabels, setOrderLabels] = useState<Record<string, string>>({});
  const [ordersById, setOrdersById] = useState<Record<string, Order>>({});
  const [medicinesById, setMedicinesById] = useState<Record<string, Medicine>>({});
  const { alert, confirm, prompt } = useAppDialog();

  useEffect(() => {
    if (!selectedRequest) {
      setBlockedItems([]);
      setSalesOfficerName('');
      setOrderLabels({});
      setOrdersById({});
      setMedicinesById({});
      return;
    }
    let cancelled = false;
    void listNonReturnableExpiryReturnItems(selectedRequest.items || [])
      .then((names) => {
        if (!cancelled) setBlockedItems(names);
      })
      .catch(() => {
        if (!cancelled) setBlockedItems([]);
      });
    const alreadyPriced = (selectedRequest.items || []).every(
      (item) => item.expiryDiscountPercent === EXPIRY_RETURN_DISCOUNT_PERCENT && item.billedUnitPrice != null
    );
    if (selectedRequest.status === 'pending' && !alreadyPriced) {
      void priceExpiryReturnItems(selectedRequest.items || [])
        .then((items) => {
          if (cancelled) return;
          const totalRefundAmount = items.reduce((sum, item) => sum + (Number(item.refundAmount) || 0), 0);
          setSelectedRequest((prev) =>
            prev && prev.id === selectedRequest.id ? { ...prev, items, totalRefundAmount } : prev
          );
        })
        .catch(() => undefined);
    }
    const salesOfficerId = String(selectedRequest.salesOfficerId || '').trim();
    if (salesOfficerId) {
      void getUserProfile(salesOfficerId)
        .then((profile) => {
          if (cancelled) return;
          setSalesOfficerName(
            String(profile?.displayName || profile?.name || profile?.email || salesOfficerId)
          );
        })
        .catch(() => {
          if (!cancelled) setSalesOfficerName(salesOfficerId);
        });
    } else {
      setSalesOfficerName('');
    }
    const orderIds = [
      ...new Set(
        (selectedRequest.items || []).map((item) => String(item.orderId || '').trim()).filter(Boolean)
      ),
    ];
    const medicineIds = [
      ...new Set(
        (selectedRequest.items || []).map((item) => String(item.medicineId || '').trim()).filter(Boolean)
      ),
    ];
    if (orderIds.length > 0 || medicineIds.length > 0) {
      void Promise.all([
        orderIds.length > 0 ? Promise.all(orderIds.map((orderId) => getOrderById(orderId))) : Promise.resolve([]),
        medicineIds.length > 0 ? getMedicinesByIdsWithBatches(medicineIds) : Promise.resolve([]),
      ])
        .then(([orders, medicines]) => {
          if (cancelled) return;
          const labels: Record<string, string> = {};
          const nextOrders: Record<string, Order> = {};
          orders.forEach((order, index) => {
            const orderId = orderIds[index];
            labels[orderId] = order ? formatOrderInvoiceLabel(order) : orderId;
            if (order) nextOrders[orderId] = order;
          });
          const nextMedicines: Record<string, Medicine> = {};
          medicines.forEach((medicine) => {
            nextMedicines[medicine.id] = medicine;
          });
          setOrderLabels(labels);
          setOrdersById(nextOrders);
          setMedicinesById(nextMedicines);
        })
        .catch(() => {
          if (!cancelled) {
            setOrderLabels({});
            setOrdersById({});
            setMedicinesById({});
          }
        });
    } else {
      setOrderLabels({});
      setOrdersById({});
      setMedicinesById({});
    }
    return () => {
      cancelled = true;
    };
  }, [selectedRequest?.id, selectedRequest?.status]);

  const { data: requests, isLoading, error, refetch } = useQuery({
    queryKey: ['expiryReturns', statusFilter],
    queryFn: () =>
      statusFilter === 'all'
        ? getExpiryReturnRequests()
        : getExpiryReturnRequests(statusFilter as ExpiryReturnStatus),
  });

  const approveMutation = useMutation({
    mutationFn: approveExpiryReturnRequest,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['expiryReturns'] });
      setSelectedRequest(null);
    },
  });

  const rejectMutation = useMutation({
    mutationFn: ({ requestId, reason }: { requestId: string; reason?: string }) =>
      rejectExpiryReturnRequest(requestId, reason),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['expiryReturns'] });
      setSelectedRequest(null);
    },
  });

  const { sortKey, sortDirection, requestSort } = useTableSort('createdAt', 'desc');

  const sortedExpiryRequests = useMemo(() => {
    const list = [...(requests || [])];
    list.sort((a, b) => {
      switch (sortKey) {
        case 'retailer':
          return applyDirection(
            compareAsc(
              `${a.retailerName || ''} ${a.retailerEmail || ''}`.toLowerCase(),
              `${b.retailerName || ''} ${b.retailerEmail || ''}`.toLowerCase()
            ),
            sortDirection
          );
        case 'amount':
          return applyDirection(compareAsc(a.totalRefundAmount ?? 0, b.totalRefundAmount ?? 0), sortDirection);
        case 'items':
          return applyDirection(compareAsc(a.items?.length ?? 0, b.items?.length ?? 0), sortDirection);
        case 'status':
          return applyDirection(compareAsc(a.status, b.status), sortDirection);
        case 'createdAt':
          return applyDirection(compareAsc(toTimeMs(a.createdAt), toTimeMs(b.createdAt)), sortDirection);
        default:
          return applyDirection(compareAsc(toTimeMs(a.createdAt), toTimeMs(b.createdAt)), 'desc');
      }
    });
    return list;
  }, [requests, sortKey, sortDirection]);

  const paymentMutation = useMutation({
    mutationFn: ({
      requestId,
      paymentReferenceNumber,
      paymentDate,
      paymentMethod,
    }: {
      requestId: string;
      paymentReferenceNumber: string;
      paymentDate: Date;
      paymentMethod: string;
    }) =>
      recordExpiryReturnPayment(requestId, {
        paymentReferenceNumber,
        paymentDate,
        paymentMethod,
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['expiryReturns'] });
      setSelectedRequest(null);
      setPaymentDialogOpen(false);
      setPaymentRef('');
      setPaymentDate(getTodayDateStringIST());
      setPaymentMethod('Bank Transfer');
    },
  });

  const handleApprove = async (req: ExpiryReturnRequest) => {
    const blocked = await listNonReturnableExpiryReturnItems(req.items || []);
    if (blocked.length > 0) {
      await alert(`Non-returnable item(s) cannot be expiry returned: ${blocked.join(', ')}.`, {
        severity: 'error',
      });
      return;
    }
    if (!(await confirm('Approve this expiry return request? The retailer can then receive payment.'))) return;
    try {
      await approveMutation.mutateAsync(req.id);
      await alert('Request approved. You can now record payment when it is done offline.', { severity: 'success' });
    } catch (err: any) {
      await alert(err.message || 'Failed to approve', { severity: 'error' });
    }
  };

  const handleReject = async (req: ExpiryReturnRequest) => {
    const reason = await prompt('Optional: Enter reason for rejection');
    try {
      await rejectMutation.mutateAsync({ requestId: req.id, reason: reason || '' });
      await alert('Request rejected', { severity: 'success' });
    } catch (err: any) {
      await alert(err.message || 'Failed to reject', { severity: 'error' });
    }
  };

  const openPaymentDialog = (req: ExpiryReturnRequest) => {
    setSelectedRequest(req);
    setPaymentRef('');
    setPaymentDate(getTodayDateStringIST());
    setPaymentMethod('Bank Transfer');
    setPaymentDialogOpen(true);
  };

  const handleRecordPayment = async () => {
    if (!selectedRequest) return;
    if (!paymentRef.trim()) {
      await alert('Payment reference number is required', { severity: 'warning' });
      return;
    }
    try {
      await paymentMutation.mutateAsync({
        requestId: selectedRequest.id,
        paymentReferenceNumber: paymentRef.trim(),
        paymentDate: new Date(paymentDate),
        paymentMethod: paymentMethod,
      });
      await alert('Payment recorded successfully', { severity: 'success' });
    } catch (err: any) {
      await alert(err.message || 'Failed to record payment', { severity: 'error' });
    }
  };

  const formatDate = (d: any) => {
    if (!d) return 'N/A';
    try {
      const date = d instanceof Date ? d : d?.toDate?.() || new Date(d);
      return format(date, 'dd MMM yyyy, HH:mm');
    } catch {
      return 'N/A';
    }
  };

  const formatAmount = (n: number) => `₹${n?.toLocaleString('en-IN') || '0'}`;

  const formatPercent = (n: number) => `${Number((Number(n) || 0).toFixed(2))}%`;

  const formatExpiry = (d: any) => {
    if (!d) return '—';
    try {
      const date = d instanceof Date ? d : d?.toDate?.() || new Date(d);
      if (Number.isNaN(date.getTime())) return '—';
      return format(date, 'MM/yy');
    } catch {
      return '—';
    }
  };

  const getStatusColor = (s: string) => {
    switch (s) {
      case 'pending':
        return 'warning';
      case 'approved':
        return 'success';
      case 'rejected':
        return 'error';
      case 'paid':
        return 'info';
      default:
        return 'default';
    }
  };

  if (isLoading) return <Loading message="Loading expiry returns..." />;
  if (error) return <Typography color="error">Failed to load expiry return requests</Typography>;

  return (
    <Box>
      <Box display="flex" justifyContent="space-between" alignItems="center" mb={3}>
        <Typography variant="h4">Expiry Returns</Typography>
        <Button variant="outlined" startIcon={<Refresh />} onClick={() => refetch()}>
          Refresh
        </Button>
      </Box>

      <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
        Expiry return requests from retailers. Approve requests, then record payment reference when payment is made offline.
      </Typography>

      <Tabs value={statusFilter} onChange={(_, v) => setStatusFilter(v)} sx={{ mb: 2 }}>
        {STATUS_OPTIONS.map((opt) => (
          <Tab key={opt.value} label={opt.label} value={opt.value} />
        ))}
      </Tabs>

      {sortedExpiryRequests.length === 0 && (
        <Alert severity="info" sx={{ mb: 2 }}>
          No {statusFilter === 'all' ? '' : statusFilter} requests.
        </Alert>
      )}

      <TableContainer component={Paper}>
        <Table>
          <TableHead>
            <TableRow>
              <SortableTableHeadCell columnId="retailer" label="Retailer" sortKey={sortKey} sortDirection={sortDirection} onRequestSort={requestSort} />
              <SortableTableHeadCell columnId="amount" label="Amount" sortKey={sortKey} sortDirection={sortDirection} onRequestSort={requestSort} />
              <SortableTableHeadCell columnId="items" label="Items" sortKey={sortKey} sortDirection={sortDirection} onRequestSort={requestSort} />
              <SortableTableHeadCell columnId="status" label="Status" sortKey={sortKey} sortDirection={sortDirection} onRequestSort={requestSort} />
              <SortableTableHeadCell columnId="createdAt" label="Submitted" sortKey={sortKey} sortDirection={sortDirection} onRequestSort={requestSort} />
              <TableCell align="right">Actions</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {sortedExpiryRequests.map((req) => (
              <TableRow key={req.id} hover>
                <TableCell>
                  <Typography fontWeight={500}>
                    {req.retailerName || req.retailerEmail || 'Retailer'}
                  </Typography>
                  {req.retailerEmail && (
                    <Typography variant="body2" color="text.secondary">
                      {req.retailerEmail}
                    </Typography>
                  )}
                </TableCell>
                <TableCell>
                  <Typography fontWeight={600}>{formatAmount(req.totalRefundAmount)}</Typography>
                </TableCell>
                <TableCell>{req.items?.length || 0} item(s)</TableCell>
                <TableCell>
                  <Chip label={req.status} color={getStatusColor(req.status) as any} size="small" />
                </TableCell>
                <TableCell>{formatDate(req.createdAt)}</TableCell>
                <TableCell align="right">
                  <IconButton
                    size="small"
                    color="primary"
                    onClick={() => setSelectedRequest(req)}
                    title="View Details"
                  >
                    <Visibility />
                  </IconButton>
                  {req.status === 'pending' && (
                    <>
                      <IconButton
                        size="small"
                        color="success"
                        onClick={() => void handleApprove(req)}
                        disabled={approveMutation.isPending}
                        title="Approve"
                      >
                        <CheckCircle />
                      </IconButton>
                      <IconButton
                        size="small"
                        color="error"
                        onClick={() => handleReject(req)}
                        disabled={rejectMutation.isPending}
                        title="Reject"
                      >
                        <Cancel />
                      </IconButton>
                    </>
                  )}
                  {req.status === 'approved' && (
                    <IconButton
                      size="small"
                      color="primary"
                      onClick={() => openPaymentDialog(req)}
                      title="Record Payment"
                    >
                      <Payment />
                    </IconButton>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </TableContainer>

      {/* Detail Dialog */}
      <Dialog open={!!selectedRequest && !paymentDialogOpen} onClose={() => setSelectedRequest(null)} maxWidth="lg" fullWidth>
        {selectedRequest && !paymentDialogOpen && (
          <>
            <DialogTitle>Expiry Return Details</DialogTitle>
            <DialogContent>
              <Box sx={{ mt: 1 }}>
                <Box sx={{ display: 'flex', gap: 1, alignItems: 'center', flexWrap: 'wrap', mb: 2 }}>
                  <Chip
                    size="small"
                    label={selectedRequest.status}
                    color={getStatusColor(selectedRequest.status) as any}
                  />
                  <Typography variant="body2" color="text.secondary">
                    Request {selectedRequest.id}
                  </Typography>
                </Box>
                <Grid container spacing={2}>
                  <Grid item xs={12} sm={6}>
                    <Typography variant="subtitle2" color="text.secondary">
                      Retailer
                    </Typography>
                    <Typography>
                      {selectedRequest.retailerName || selectedRequest.retailerEmail || '—'}
                    </Typography>
                    {selectedRequest.retailerEmail && (
                      <Typography variant="body2" color="text.secondary">
                        {selectedRequest.retailerEmail}
                      </Typography>
                    )}
                  </Grid>
                  <Grid item xs={12} sm={6}>
                    <Typography variant="subtitle2" color="text.secondary">
                      Sales officer
                    </Typography>
                    <Typography>{salesOfficerName || selectedRequest.salesOfficerId || '—'}</Typography>
                  </Grid>
                  <Grid item xs={12} sm={6}>
                    <Typography variant="subtitle2" color="text.secondary">
                      Submitted
                    </Typography>
                    <Typography>{formatDate(selectedRequest.createdAt)}</Typography>
                  </Grid>
                  <Grid item xs={12} sm={6}>
                    <Typography variant="subtitle2" color="text.secondary">
                      Total Amount
                    </Typography>
                    <Typography variant="h6">{formatAmount(selectedRequest.totalRefundAmount)}</Typography>
                  </Grid>
                  {selectedRequest.approvedAt && (
                    <Grid item xs={12} sm={6}>
                      <Typography variant="subtitle2" color="text.secondary">
                        Approved
                      </Typography>
                      <Typography>{formatDate(selectedRequest.approvedAt)}</Typography>
                    </Grid>
                  )}
                  {selectedRequest.rejectedAt && (
                    <Grid item xs={12} sm={6}>
                      <Typography variant="subtitle2" color="text.secondary">
                        Rejected
                      </Typography>
                      <Typography>{formatDate(selectedRequest.rejectedAt)}</Typography>
                    </Grid>
                  )}
                  {selectedRequest.paidAt && (
                    <Grid item xs={12} sm={6}>
                      <Typography variant="subtitle2" color="text.secondary">
                        Paid
                      </Typography>
                      <Typography>{formatDate(selectedRequest.paidAt)}</Typography>
                    </Grid>
                  )}
                </Grid>
                {selectedRequest.rejectionReason && (
                  <>
                    <Typography variant="subtitle2" color="text.secondary" sx={{ mt: 2 }}>
                      Rejection reason
                    </Typography>
                    <Typography>{selectedRequest.rejectionReason}</Typography>
                  </>
                )}
                <Typography variant="body2" color="text.secondary" sx={{ mt: 2 }}>
                  Expiry returns are accepted at {EXPIRY_RETURN_DISCOUNT_PERCENT}% discount on the billed rate.
                  Scheme free units refund ₹0.
                </Typography>
                {selectedRequest.soNotes && (
                  <>
                    <Typography variant="subtitle2" color="text.secondary" sx={{ mt: 2 }}>
                      SO Notes
                    </Typography>
                    <Typography>{selectedRequest.soNotes}</Typography>
                  </>
                )}
                <Typography variant="subtitle2" color="text.secondary" sx={{ mt: 2 }}>
                  Items
                </Typography>
                {blockedItems.length > 0 && (
                  <Alert severity="error" sx={{ mt: 1 }}>
                    Non-returnable item(s) cannot be expiry returned: {blockedItems.join(', ')}.
                  </Alert>
                )}
                <TableContainer component={Paper} variant="outlined" sx={{ mt: 1, overflowX: 'auto' }}>
                  <Table size="small">
                    <TableHead>
                      <TableRow>
                        <TableCell>Medicine</TableCell>
                        <TableCell>Order</TableCell>
                        <TableCell>Batch</TableCell>
                        <TableCell>Expiry</TableCell>
                        <TableCell align="right">Qty</TableCell>
                        <TableCell align="right">Paid</TableCell>
                        <TableCell align="right">Free</TableCell>
                        <TableCell align="right">MRP</TableCell>
                        <TableCell align="right">Purchase rate</TableCell>
                        <TableCell align="right">Trade disc.</TableCell>
                        <TableCell align="right">GST</TableCell>
                        <TableCell align="right">Billed rate</TableCell>
                        <TableCell align="right">Discount</TableCell>
                        <TableCell align="right">Refund / unit</TableCell>
                        <TableCell align="right">Amount</TableCell>
                      </TableRow>
                    </TableHead>
                    <TableBody>
                      {selectedRequest.items?.map((it, idx) => {
                        const orderId = String(it.orderId || '').trim();
                        const paidQty =
                          it.paidQuantity != null ? it.paidQuantity : it.freeQuantity ? Math.max(0, it.quantity - it.freeQuantity) : it.quantity;
                        const freeQty = it.freeQuantity != null ? it.freeQuantity : 0;
                        const pricing = expiryReturnLinePricing(
                          orderId ? ordersById[orderId] : undefined,
                          it,
                          medicinesById[String(it.medicineId || '').trim()]
                        );
                        return (
                          <TableRow key={idx}>
                            <TableCell>
                              {it.medicineName}
                              {blockedItems.includes(
                                `${it.medicineName || it.medicineId || 'Unknown item'}${
                                  String(it.batchNumber || '').trim()
                                    ? ` (batch ${String(it.batchNumber).trim()})`
                                    : ''
                                }`
                              ) ? (
                                <Chip size="small" label="Non-returnable" color="warning" sx={{ ml: 1 }} />
                              ) : null}
                            </TableCell>
                            <TableCell>
                              {orderId ? (
                                <Button
                                  size="small"
                                  onClick={() => navigate(`/orders/${orderId}`)}
                                  sx={{ textTransform: 'none', px: 0, minWidth: 0 }}
                                >
                                  {orderLabels[orderId] || orderId}
                                </Button>
                              ) : (
                                '—'
                              )}
                            </TableCell>
                            <TableCell>{it.batchNumber || '—'}</TableCell>
                            <TableCell>{formatExpiry(it.expiryDate)}</TableCell>
                            <TableCell align="right">{it.quantity}</TableCell>
                            <TableCell align="right">{paidQty}</TableCell>
                            <TableCell align="right">{freeQty}</TableCell>
                            <TableCell align="right">
                              {pricing.mrp > 0 ? formatAmount(pricing.mrp) : '—'}
                            </TableCell>
                            <TableCell align="right">
                              {pricing.purchasePrice > 0 ? formatAmount(pricing.purchasePrice) : '—'}
                            </TableCell>
                            <TableCell align="right">
                              {pricing.purchasePrice > 0 ? formatPercent(pricing.discountPercentage) : '—'}
                            </TableCell>
                            <TableCell align="right">
                              {pricing.gstRate > 0 ? formatPercent(pricing.gstRate) : '—'}
                            </TableCell>
                            <TableCell align="right">
                              {pricing.billedUnitPrice > 0
                                ? formatAmount(pricing.billedUnitPrice)
                                : it.billedUnitPrice != null
                                  ? formatAmount(it.billedUnitPrice)
                                  : '—'}
                            </TableCell>
                            <TableCell align="right">
                              {it.expiryDiscountPercent != null
                                ? `${it.expiryDiscountPercent}%`
                                : `${EXPIRY_RETURN_DISCOUNT_PERCENT}%`}
                            </TableCell>
                            <TableCell align="right">{formatAmount(it.unitRefundPrice)}</TableCell>
                            <TableCell align="right">{formatAmount(it.refundAmount)}</TableCell>
                          </TableRow>
                        );
                      })}
                    </TableBody>
                  </Table>
                </TableContainer>
                <Typography variant="subtitle2" color="text.secondary" sx={{ mt: 2 }}>
                  Price calculation
                </Typography>
                {(selectedRequest.items || []).map((it, idx) => {
                  const orderId = String(it.orderId || '').trim();
                  const paidQty =
                    it.paidQuantity != null
                      ? it.paidQuantity
                      : it.freeQuantity
                        ? Math.max(0, it.quantity - it.freeQuantity)
                        : it.quantity;
                  const freeQty = it.freeQuantity != null ? it.freeQuantity : 0;
                  const pricing = expiryReturnLinePricing(
                    orderId ? ordersById[orderId] : undefined,
                    it,
                    medicinesById[String(it.medicineId || '').trim()]
                  );
                  const billed = pricing.billedUnitPrice || Number(it.billedUnitPrice) || 0;
                  const discountPercent = it.expiryDiscountPercent ?? EXPIRY_RETURN_DISCOUNT_PERCENT;
                  const discountAmount = billed > 0 ? expiryReturnDiscountAmount(billed) : 0;
                  return (
                    <Paper key={`calc-${idx}`} variant="outlined" sx={{ mt: 1, p: 1.5 }}>
                      <Typography fontWeight={600}>{it.medicineName}</Typography>
                      <Typography variant="body2" color="text.secondary">
                        Batch {it.batchNumber || '—'} · Qty {it.quantity} ({paidQty} paid + {freeQty} free)
                      </Typography>
                      <Box sx={{ mt: 1, display: 'grid', gap: 0.5 }}>
                        <Typography variant="body2">
                          MRP: {pricing.mrp > 0 ? formatAmount(pricing.mrp) : '—'}
                        </Typography>
                        <Typography variant="body2">
                          Purchase rate: {pricing.purchasePrice > 0 ? formatAmount(pricing.purchasePrice) : '—'}
                        </Typography>
                        <Typography variant="body2">
                          Trade discount:{' '}
                          {pricing.purchasePrice > 0 ? formatPercent(pricing.discountPercentage) : '—'}
                        </Typography>
                        <Typography variant="body2">
                          GST: {pricing.gstRate > 0 ? formatPercent(pricing.gstRate) : '—'}
                        </Typography>
                        <Typography variant="body2">
                          Billed rate:{' '}
                          {pricing.purchasePrice > 0
                            ? `${formatAmount(pricing.purchasePrice)} × (1 − ${formatPercent(pricing.discountPercentage)}) × (1 + ${formatPercent(pricing.gstRate)}) = ${billed > 0 ? formatAmount(billed) : '—'}`
                            : billed > 0
                              ? formatAmount(billed)
                              : '—'}
                        </Typography>
                        <Typography variant="body2">
                          Expiry discount {discountPercent}%: {billed > 0 ? `− ${formatAmount(discountAmount)}` : '—'}
                        </Typography>
                        <Typography variant="body2">
                          Refund / unit: {billed > 0 ? formatAmount(billed) : '—'} −{' '}
                          {billed > 0 ? formatAmount(discountAmount) : '—'} = {formatAmount(it.unitRefundPrice)}
                        </Typography>
                        <Typography variant="body2" fontWeight={700}>
                          Line refund: {paidQty} × {formatAmount(it.unitRefundPrice)} = {formatAmount(it.refundAmount)}
                        </Typography>
                      </Box>
                    </Paper>
                  );
                })}
                {selectedRequest.status === 'paid' && selectedRequest.paymentReferenceNumber && (
                  <>
                    <Typography variant="subtitle2" color="text.secondary" sx={{ mt: 2 }}>
                      Payment
                    </Typography>
                    <Typography>
                      Ref: {selectedRequest.paymentReferenceNumber} | {selectedRequest.paymentMethod || 'N/A'} |{' '}
                      {formatDate(selectedRequest.paymentDate || selectedRequest.paidAt)}
                    </Typography>
                  </>
                )}
              </Box>
            </DialogContent>
            <DialogActions>
              <Button onClick={() => setSelectedRequest(null)}>Close</Button>
              {selectedRequest.status === 'pending' && (
                <>
                  <Button
                    color="error"
                    variant="outlined"
                    onClick={() => handleReject(selectedRequest)}
                    disabled={rejectMutation.isPending}
                  >
                    Reject
                  </Button>
                  <Button
                    color="success"
                    variant="contained"
                    onClick={() => void handleApprove(selectedRequest)}
                    disabled={approveMutation.isPending || blockedItems.length > 0}
                  >
                    {approveMutation.isPending ? 'Approving...' : 'Approve'}
                  </Button>
                </>
              )}
              {selectedRequest.status === 'approved' && (
                <Button color="primary" variant="contained" onClick={() => openPaymentDialog(selectedRequest)}>
                  Record Payment
                </Button>
              )}
            </DialogActions>
          </>
        )}
      </Dialog>

      {/* Record Payment Dialog */}
      <Dialog
        open={paymentDialogOpen}
        onClose={() => {
          setPaymentDialogOpen(false);
          setSelectedRequest(null);
        }}
        maxWidth="xs"
        fullWidth
      >
        <DialogTitle>Record Payment (Offline)</DialogTitle>
        <DialogContent>
          <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
            Payment is made offline. Enter the payment reference number (UTR, cheque no, receipt no, etc.) for audit.
          </Typography>
          <TextField
            fullWidth
            label="Payment Reference Number *"
            value={paymentRef}
            onChange={(e) => setPaymentRef(e.target.value)}
            placeholder="e.g. UTR123456789, CHQ001"
            sx={{ mb: 2 }}
          />
          <TextField
            fullWidth
            label="Payment Date"
            type="date"
            value={paymentDate}
            onChange={(e) => setPaymentDate(e.target.value)}
            InputLabelProps={{ shrink: true }}
            sx={{ mb: 2 }}
          />
          <TextField
            fullWidth
            select
            label="Payment Method"
            value={paymentMethod}
            onChange={(e) => setPaymentMethod(e.target.value)}
            SelectProps={{ native: true }}
          >
            {PAYMENT_METHODS.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </TextField>
        </DialogContent>
        <DialogActions>
          <Button
            onClick={() => {
              setPaymentDialogOpen(false);
              setSelectedRequest(null);
            }}
          >
            Cancel
          </Button>
          <Button
            color="primary"
            variant="contained"
            onClick={handleRecordPayment}
            disabled={!paymentRef.trim() || paymentMutation.isPending}
          >
            {paymentMutation.isPending ? 'Saving...' : 'Record Payment'}
          </Button>
        </DialogActions>
      </Dialog>
    </Box>
  );
};
