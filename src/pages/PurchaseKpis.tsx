import React, { useMemo, useState } from 'react';
import {
  Accordion,
  AccordionDetails,
  AccordionSummary,
  Alert,
  Box,
  Button,
  Card,
  CardContent,
  Grid,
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
import { Download, ExpandMore, Speed } from '@mui/icons-material';
import { useQuery } from '@tanstack/react-query';
import * as XLSX from 'xlsx';
import { Breadcrumbs } from '../components/Breadcrumbs';
import { Loading } from '../components/Loading';
import { loadPurchaseKpiSources } from '../services/purchaseKpis';
import { getTodayDateStringIST, istDateStampCompact } from '../utils/dateTime';
import {
  buildPurchaseKpiReport,
  formatKpiPercent,
  istMonthStartMonthsAgo,
  PURCHASE_KPI_CUTOFF_HOUR_IST,
  type PurchaseKpiBucket,
} from '../utils/purchaseKpi';

function countText(count: number, total: number, unit: string): string {
  return `${count.toLocaleString('en-IN')} of ${total.toLocaleString('en-IN')} ${unit}`;
}

function RateCell({
  primary,
  secondary,
}: {
  primary: string;
  secondary: string;
}) {
  return (
    <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>
      <Typography variant="body2">{primary}</Typography>
      <Typography variant="caption" color="text.secondary" display="block">
        {secondary}
      </Typography>
    </TableCell>
  );
}

function bucketCells(row: PurchaseKpiBucket) {
  return {
    wrongProducts: {
      primary: formatKpiPercent(row.wrongProducts.count, row.wrongProducts.total),
      secondary: countText(row.wrongProducts.count, row.wrongProducts.total, 'lines'),
    },
    wrongBills: {
      primary: formatKpiPercent(row.wrongBills.count, row.wrongBills.total),
      secondary: countText(row.wrongBills.count, row.wrongBills.total, 'bills'),
    },
    notReturned: {
      primary: formatKpiPercent(row.notReturned.count, row.notReturned.total),
      secondary: countText(row.notReturned.count, row.notReturned.total, 'lines'),
    },
    shownShort: {
      primary: formatKpiPercent(row.shownShort.qty, row.shownShort.qtyTotal),
      secondary: countText(Math.round(row.shownShort.qty), Math.round(row.shownShort.qtyTotal), 'units'),
    },
    nextDay: {
      primary: row.nextDayOrders.total > 0 ? row.nextDayOrders.count.toLocaleString('en-IN') : '—',
      secondary: formatKpiPercent(row.nextDayOrders.count, row.nextDayOrders.total),
    },
    listClosure: {
      primary: formatKpiPercent(row.listClosure.count, row.listClosure.total),
      secondary: countText(row.listClosure.count, row.listClosure.total, 'lines'),
    },
    sameDay: {
      primary: formatKpiPercent(row.sameDayInward.count, row.sameDayInward.total),
      secondary: countText(row.sameDayInward.count, row.sameDayInward.total, 'bills'),
    },
  };
}

export const PurchaseKpisPage: React.FC = () => {
  const [fromDate, setFromDate] = useState(() => istMonthStartMonthsAgo(2));
  const [toDate, setToDate] = useState(() => getTodayDateStringIST());
  const dateRangeInvalid = Boolean(fromDate && toDate && fromDate > toDate);
  const rangeOk = Boolean(fromDate && toDate && !dateRangeInvalid);

  const { data, isLoading, isError, refetch, isFetching } = useQuery({
    queryKey: ['purchaseKpis', fromDate, toDate],
    queryFn: () => loadPurchaseKpiSources(fromDate, toDate),
    enabled: rangeOk,
  });

  const report = useMemo(
    () => (data ? buildPurchaseKpiReport({ ...data, now: new Date() }) : null),
    [data]
  );

  const cards = report
    ? [
        {
          title: 'Wrong products returned',
          value: formatKpiPercent(report.total.wrongProducts.count, report.total.wrongProducts.total),
          sub: `${countText(report.total.wrongProducts.count, report.total.wrongProducts.total, 'return lines')} · ${Math.round(report.total.wrongProducts.qty).toLocaleString('en-IN')} units`,
          hint: 'Lower is better',
        },
        {
          title: 'Wrong bills',
          value: formatKpiPercent(report.total.wrongBills.count, report.total.wrongBills.total),
          sub: `${report.total.wrongBills.purchaseBills.toLocaleString('en-IN')} purchase · ${report.total.wrongBills.salesBills.toLocaleString('en-IN')} sales, of ${report.total.wrongBills.total.toLocaleString('en-IN')} bills`,
          hint: 'Lower is better',
        },
        {
          title: 'Not returned to vendor',
          value: formatKpiPercent(report.total.notReturned.count, report.total.notReturned.total),
          sub: `${report.total.notReturned.pending.toLocaleString('en-IN')} still pending · ${report.total.notReturned.markedNotReturned.toLocaleString('en-IN')} marked not returned`,
          hint: 'Lower is better',
        },
        {
          title: 'Products shown short',
          value: formatKpiPercent(report.total.shownShort.qty, report.total.shownShort.qtyTotal),
          sub: `${countText(Math.round(report.total.shownShort.qty), Math.round(report.total.shownShort.qtyTotal), 'units')} · ${formatKpiPercent(report.total.shownShort.count, report.total.shownShort.total)} of lines`,
          hint: 'Lower is better',
        },
        {
          title: 'Orders moved to next day',
          value:
            report.total.nextDayOrders.total > 0
              ? report.total.nextDayOrders.count.toLocaleString('en-IN')
              : '—',
          sub: `${formatKpiPercent(report.total.nextDayOrders.count, report.total.nextDayOrders.total)} of ${report.total.nextDayOrders.total.toLocaleString('en-IN')} orders`,
          hint: 'Lower is better',
        },
        {
          title: `Purchase list closed by ${PURCHASE_KPI_CUTOFF_HOUR_IST}:00`,
          value: formatKpiPercent(report.total.listClosure.count, report.total.listClosure.total),
          sub: countText(report.total.listClosure.count, report.total.listClosure.total, 'lines'),
          hint: 'Higher is better',
        },
        {
          title: 'Same-day inward',
          value: formatKpiPercent(report.total.sameDayInward.count, report.total.sameDayInward.total),
          sub: `${countText(report.total.sameDayInward.count, report.total.sameDayInward.total, 'bills')} · ${formatKpiPercent(report.total.sameDayInward.lines, report.total.sameDayInward.lineTotal)} of lines`,
          hint: 'Higher is better',
        },
      ]
    : [];

  const handleExport = () => {
    if (!report) return;
    const rows = [...report.months, report.total].map((row) => {
      const cells = bucketCells(row);
      return {
        Month: row.label,
        'Wrong products %': cells.wrongProducts.primary,
        'Wrong product lines': row.wrongProducts.count,
        'Return lines': row.wrongProducts.total,
        'Wrong bills %': cells.wrongBills.primary,
        'Wrong bills': row.wrongBills.count,
        Bills: row.wrongBills.total,
        'Not returned %': cells.notReturned.primary,
        'Not returned lines': row.notReturned.count,
        'Vendor return lines': row.notReturned.total,
        'Shown short % of units': cells.shownShort.primary,
        'Short units': Math.round(row.shownShort.qty),
        'Ordered units': Math.round(row.shownShort.qtyTotal),
        'Next-day orders': row.nextDayOrders.count,
        'Orders in the rate': row.nextDayOrders.total,
        'List closed by 6 PM %': cells.listClosure.primary,
        'Lines closed on time': row.listClosure.count,
        'Purchase list lines': row.listClosure.total,
        'Same-day inward %': cells.sameDay.primary,
        'Same-day bills': row.sameDayInward.count,
        'Purchase bills': row.sameDayInward.total,
      };
    });
    const sheet = XLSX.utils.json_to_sheet(rows);
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(book, sheet, 'Purchase KPIs');
    XLSX.writeFile(book, `purchase-kpis-${istDateStampCompact()}.xlsx`);
  };

  return (
    <Box>
      <Breadcrumbs items={[{ label: 'Purchase KPIs' }]} />
      <Box display="flex" justifyContent="space-between" alignItems="flex-start" flexWrap="wrap" gap={1} mb={2}>
        <Box display="flex" alignItems="flex-start" gap={1}>
          <Speed color="primary" sx={{ mt: 0.5 }} />
          <Box>
            <Typography variant="h4">Purchase KPIs</Typography>
            <Typography variant="body2" color="text.secondary" sx={{ maxWidth: 720 }}>
              Team baseline for the purchase coordinator. The page opens on the last 3 months,
              including this month. There is no target yet — these are the rates the books show.
            </Typography>
          </Box>
        </Box>
        <Button
          variant="outlined"
          startIcon={<Download />}
          onClick={handleExport}
          disabled={!report}
        >
          Export Excel
        </Button>
      </Box>

      <Paper sx={{ p: 2, mb: 2 }}>
        <Grid container spacing={2} alignItems="center">
          <Grid item xs={12} sm={4} md={3}>
            <TextField
              fullWidth
              size="small"
              label="From"
              type="date"
              value={fromDate}
              onChange={(e) => setFromDate(e.target.value)}
              InputLabelProps={{ shrink: true }}
            />
          </Grid>
          <Grid item xs={12} sm={4} md={3}>
            <TextField
              fullWidth
              size="small"
              label="To"
              type="date"
              value={toDate}
              onChange={(e) => setToDate(e.target.value)}
              InputLabelProps={{ shrink: true }}
            />
          </Grid>
        </Grid>
        {dateRangeInvalid && (
          <Typography variant="caption" color="error" sx={{ display: 'block', mt: 1 }}>
            From date must be on or before To date.
          </Typography>
        )}
      </Paper>

      {isLoading || (isFetching && !report) ? (
        <Loading message="Loading purchase KPIs…" />
      ) : isError ? (
        <Alert
          severity="error"
          action={
            <Button color="inherit" size="small" onClick={() => void refetch()}>
              Retry
            </Button>
          }
        >
          Could not load the purchase KPI books.
        </Alert>
      ) : report ? (
        <>
          <Grid container spacing={2} sx={{ mb: 2 }}>
            {cards.map((card) => (
              <Grid item xs={12} sm={6} md={4} key={card.title}>
                <Card sx={{ height: '100%' }}>
                  <CardContent>
                    <Typography color="text.secondary" variant="subtitle2">
                      {card.title}
                    </Typography>
                    <Typography variant="h4" sx={{ my: 0.5 }}>
                      {card.value}
                    </Typography>
                    <Typography variant="body2">{card.sub}</Typography>
                    <Typography variant="caption" color="text.secondary">
                      {card.hint}
                    </Typography>
                  </CardContent>
                </Card>
              </Grid>
            ))}
          </Grid>

          {(report.purchaseReturnLinesWithoutReason > 0 ||
            report.ordersMissingProcessTime > 0 ||
            report.listItemsWithoutTime > 0) && (
            <Alert severity="info" sx={{ mb: 2 }}>
              {report.purchaseReturnLinesWithoutReason > 0
                ? `${report.purchaseReturnLinesWithoutReason.toLocaleString('en-IN')} purchase-return lines have no reason written, so they are not counted as wrong product. `
                : ''}
              {report.ordersMissingProcessTime > 0
                ? `${report.ordersMissingProcessTime.toLocaleString('en-IN')} fulfilled orders have no fulfillment time, so they are left out of the next-day rate. `
                : ''}
              {report.listItemsWithoutTime > 0
                ? `${report.listItemsWithoutTime.toLocaleString('en-IN')} purchase-list lines were marked found or short with no time saved, so they are left out of the 6 PM closure rate.`
                : ''}
            </Alert>
          )}

          <TableContainer component={Paper} sx={{ mb: 2 }}>
            <Table size="small">
              <TableHead>
                <TableRow>
                  <TableCell>Month</TableCell>
                  <TableCell align="right">Wrong products</TableCell>
                  <TableCell align="right">Wrong bills</TableCell>
                  <TableCell align="right">Not returned</TableCell>
                  <TableCell align="right">Shown short</TableCell>
                  <TableCell align="right">Next-day orders</TableCell>
                  <TableCell align="right">List by 6 PM</TableCell>
                  <TableCell align="right">Same-day inward</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {[...report.months, report.total].map((row) => {
                  const cells = bucketCells(row);
                  const emphasize = row.key === 'total';
                  return (
                    <TableRow key={row.key} hover selected={emphasize}>
                      <TableCell sx={{ fontWeight: emphasize ? 700 : 400 }}>{row.label}</TableCell>
                      <RateCell {...cells.wrongProducts} />
                      <RateCell {...cells.wrongBills} />
                      <RateCell {...cells.notReturned} />
                      <RateCell {...cells.shownShort} />
                      <RateCell {...cells.nextDay} />
                      <RateCell {...cells.listClosure} />
                      <RateCell {...cells.sameDay} />
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </TableContainer>

          <Accordion>
            <AccordionSummary expandIcon={<ExpandMore />}>
              <Typography>How each number is counted</Typography>
            </AccordionSummary>
            <AccordionDetails>
              <Box display="flex" flexDirection="column" gap={1.5}>
                <Typography variant="body2">
                  <strong>Wrong products returned.</strong> Return lines whose reason or notes say the
                  product was wrong (wrong product, wrong item, wrong medicine, shipped wrong, galat
                  product). This covers purchase returns to vendors and retailer order returns. Expiry,
                  damage, and blank reasons stay out of the rate. Percent is lines, with units beside it.
                </Typography>
                <Typography variant="body2">
                  <strong>Wrong bills.</strong> A purchase bill counts when a line’s pack batch differs
                  from the batch printed on the bill, or the bill notes say the bill, rate, or quantity
                  was wrong. A sales bill counts when a credit or debit note in this date range says it
                  was a billing correction. Percent is those bills divided by purchase bills plus sales
                  invoices.
                </Typography>
                <Typography variant="body2">
                  <strong>Not returned to vendor.</strong> Purchase-return lines still pending, or marked
                  not returned, divided by every purchase-return line raised in the range. Older returns
                  that already deducted stock count as returned.
                </Typography>
                <Typography variant="body2">
                  <strong>Products shown short.</strong> On orders that have left pickup, units that were
                  billed short, skipped, or still a product request, divided by units ordered. Pending and
                  picked-up orders are still being worked, so they are not short yet. Cancelled orders are
                  excluded.
                </Typography>
                <Typography variant="body2">
                  <strong>Orders moved to next day.</strong> Orders whose fulfillment, dispatch, or
                  delivery started on a later IST day than the order date, plus orders still pending or
                  picked up from a previous day. The count is the headline. Orders with no fulfillment
                  time on the timeline are left out.
                </Typography>
                <Typography variant="body2">
                  <strong>Purchase list closed by {PURCHASE_KPI_CUTOFF_HOUR_IST}:00 IST.</strong> On the
                  day’s latest purchase list, lines marked found, partial, or not found at or before 6:00
                  PM IST. Lines still pending after 6:00 PM count as missed. Today’s list stays open until
                  6:00 PM. The noon list is ignored once the 3:00 PM list replaces it.
                </Typography>
                <Typography variant="body2">
                  <strong>Same-day inward.</strong> Purchase bills whose entry date is the same IST day as
                  the vendor bill date, divided by purchase bills in the range.
                </Typography>
              </Box>
            </AccordionDetails>
          </Accordion>
        </>
      ) : null}
    </Box>
  );
};
