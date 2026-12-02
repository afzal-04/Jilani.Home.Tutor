// src/app/api/parent-attendance/report/route.ts

import { NextRequest, NextResponse } from 'next/server';
import { getAdminDb } from '@/lib/firebaseAdmin';
import { getCurrentCycle, toDateStr, formatCycleLabel } from '../../../../lib/attendanceCycle';

/**
 * Returns the cycle window for browsing attendance history.
 *
 * All offsets use start-date-anchored billing cycles:
 * - cycleOffset === 0  →  current billing cycle  (e.g. 05 Oct – 04 Nov)
 * - cycleOffset === -1 →  previous billing cycle (e.g. 05 Sep – 04 Oct)
 * - cycleOffset === -2 →  two cycles ago, etc.
 *
 * This ensures "Previous Cycle" always shows the actual billing period that
 * the class was running, not a calendar month that may not match the real window.
 */
function getCycleAtOffset(
  startDateStr: string,
  today: Date,
  cycleOffset: number,
): { startStr: string; endStr: string; label: string } {
  // Fallback when there's no start date: use calendar months
  if (!startDateStr) {
    const base = new Date(today.getFullYear(), today.getMonth() + cycleOffset, 1);
    const next = new Date(base.getFullYear(), base.getMonth() + 1, 1);
    return {
      startStr: toDateStr(base),
      endStr:   toDateStr(next),
      label:    base.toLocaleDateString('en-IN', { month: 'long', year: 'numeric' }),
    };
  }

  // ── Start-date-anchored cycle at the given offset ────────────────────────
  // First find the current cycle, then step back |cycleOffset| months.
  const currentCycle = getCurrentCycle(startDateStr, today);
  if (cycleOffset === 0) return currentCycle;

  // Walk backwards from the assignment's start date by |cycleOffset| months
  const anchor = new Date(startDateStr);
  const cycleStart = new Date(anchor);
  cycleStart.setMonth(cycleStart.getMonth() + cycleOffset); // cycleOffset is negative
  const cycleEnd = new Date(cycleStart);
  cycleEnd.setMonth(cycleEnd.getMonth() + 1);
  const startStr = toDateStr(cycleStart);
  const endStr = toDateStr(cycleEnd);
  return { startStr, endStr, label: formatCycleLabel(startStr, endStr) };
}


// Normalizes subject strings so variations like "Maths and Physics", "Maths,Physics",
// "Physics , Maths", and "Maths & Physics" all map to the identical canonical key.
function normalizeSubject(sub: string): string {
  if (!sub) return '';
  return sub
    .toLowerCase()
    .replace(/\band\b/g, ',')
    .replace(/&/g, ',')
    .replace(/\s*,\s*/g, ',')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
    .sort()
    .join(',');
}

function normalizeName(name: string): string {
  return (name || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function monthLabelFromDateStr(dateStr: string, fallback: Date): string {
  const [y, m] = (dateStr || '').split('-').map(Number);
  if (y && m) {
    return new Date(y, m - 1, 1).toLocaleString('en-IN', { month: 'long', year: 'numeric' });
  }
  return fallback.toLocaleString('en-IN', { month: 'long', year: 'numeric' });
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const { phone, cycleOffset: rawOffset } = body as { phone: string; cycleOffset?: number };
    if (!phone || typeof phone !== 'string') {
      return NextResponse.json({ error: 'Phone number required' }, { status: 400 });
    }
    // clamp offset to a safe range (0 down to -12)
    const cycleOffset = Math.max(-12, Math.min(0, typeof rawOffset === 'number' ? rawOffset : 0));
    const cleaned = phone.trim();
    const db = getAdminDb();

    // 1) Verify the parent exists — this is the ONLY thing that identifies the caller.
    const parentSnap = await db.collection('parents').where('phone', '==', cleaned).limit(1).get();
    if (parentSnap.empty) {
      return NextResponse.json({ error: 'No parent found with that phone number' }, { status: 404 });
    }
    const parentData = parentSnap.docs[0].data();
    const parentDocName = (parentData.name || '').trim();
    const parentDocStudent = (parentData.studentName || '').trim();

    // 2) Fetch ALL class assignments for this parent (active, completed, paused).
    // Each assignment document represents a specific tuition cycle/month.
    const aSnap = await db.collection('classes')
      .where('parentPhone', '==', cleaned)
      .get();

    if (aSnap.empty) {
      return NextResponse.json({
        parentName: parentDocName || 'Parent',
        classes: [],
        studentNames: [],
        cycleLabel: 'No Cycles Available',
        feeMonthLabel: 'This Month',
        records: [],
        summary: [],
        fees: [],
        cycleOffset: 0,
        minCycleOffset: 0,
      });
    }

    const allAssignmentDocs = aSnap.docs.map(d => ({ id: d.id, ...d.data() } as any));

    // ── Group assignments by canonical subject + classLevel ─────────────────
    // Key = normalizeSubject(subject)::classLevel.
    //
    // 1. Identify the student's currently active / ongoing tuition slots.
    //    We ONLY follow the timeline of ongoing slots so that discontinued
    //    past classes (e.g. an old Class 8 batch that ended months ago) do NOT
    //    get resurrected as extra cards when viewing previous cycles of the
    //    student's current Class 11 tuition.
    const slotKey = (doc: any) => `${normalizeSubject(doc.subject)}::${(doc.classLevel || '').trim().toLowerCase()}`;

    const activeDocs = allAssignmentDocs.filter(d => d.status === 'active' || d.status === 'paused');
    let allowedSlotKeys = new Set(activeDocs.map(d => slotKey(d)));

    // Fallback: if all classes are completed (alumni parent), allow all slots
    if (allowedSlotKeys.size === 0) {
      allowedSlotKeys = new Set(allAssignmentDocs.map(d => slotKey(d)));
    }

    // 2. Group all historical docs belonging to these active tuition slots
    const classGroups = new Map<string, any[]>();
    allAssignmentDocs.forEach(doc => {
      const key = slotKey(doc);
      if (!allowedSlotKeys.has(key)) return;
      if (!classGroups.has(key)) classGroups.set(key, []);
      classGroups.get(key)!.push(doc);
    });

    // Sort every group chronologically ascending so index 0 = oldest assignment.
    classGroups.forEach(groupDocs => {
      groupDocs.sort((a, b) => {
        const dateA = (a.startDate || '').split('T')[0];
        const dateB = (b.startDate || '').split('T')[0];
        if (dateA && dateB) return dateA.localeCompare(dateB);
        return (a.createdAt?._seconds || 0) - (b.createdAt?._seconds || 0);
      });
    });

    const now = new Date();

    // minCycleOffset is computed from the deepest historical slot among the allowed slots
    const maxCycles = Math.max(...Array.from(classGroups.values()).map(g => g.length), 1);
    const minCycleOffset = -(maxCycles - 1);

    // For the requested cycleOffset (0 = current/latest, -1 = previous assignment, etc.),
    // pick the exact assignment document and derive its start and end window directly from the assignments.
    const classesWithCycle: any[] = [];
    classGroups.forEach(groupDocs => {
      const latestIndex = groupDocs.length - 1;
      const targetIndex = latestIndex + cycleOffset;

      if (targetIndex >= 0 && targetIndex <= latestIndex) {
        const assignment = groupDocs[targetIndex];
        const startStr = (assignment.startDate || '').split('T')[0] || toDateStr(now);

        let endStr: string;
        let label: string;

        if (targetIndex < latestIndex) {
          // Completed past cycle: end is the start date of the NEXT assignment
          const nextStartStr = (groupDocs[targetIndex + 1].startDate || '').split('T')[0];
          if (nextStartStr) {
            endStr = nextStartStr;
            label = formatCycleLabel(startStr, endStr);
          } else {
            const sDate = new Date(startStr);
            sDate.setMonth(sDate.getMonth() + 1);
            endStr = toDateStr(sDate);
            label = formatCycleLabel(startStr, endStr);
          }
        } else {
          // Current / latest assignment cycle: continues until marked completed
          const sDate = new Date(startStr);
          const nominalEnd = new Date(sDate);
          nominalEnd.setMonth(nominalEnd.getMonth() + 1);
          const nominalEndStr = toDateStr(nominalEnd);
          // Query allows ongoing sessions while active
          const queryEnd = new Date(Math.max(nominalEnd.getTime(), now.getTime() + 86400000 * 60));
          endStr = toDateStr(queryEnd);
          label = formatCycleLabel(startStr, nominalEndStr);
        }

        classesWithCycle.push({
          ...assignment,
          cycle: { startStr, endStr, label },
        });
      } else {
        // Offset extends beyond existing assignment records: step backwards from the oldest assignment
        const oldestAssignment = groupDocs[0];
        const oldestStart = (oldestAssignment.startDate || '').split('T')[0] || toDateStr(now);
        const sDate = new Date(oldestStart);
        sDate.setMonth(sDate.getMonth() + (targetIndex)); // targetIndex is negative
        const eDate = new Date(sDate);
        eDate.setMonth(eDate.getMonth() + 1);

        const startStr = toDateStr(sDate);
        const endStr = toDateStr(eDate);
        const label = formatCycleLabel(startStr, endStr);

        classesWithCycle.push({
          ...oldestAssignment,
          cycle: { startStr, endStr, label },
        });
      }
    });

    // Resolve Student & Parent Names:
    const resolvedStudentName =
      parentDocStudent ||
      classesWithCycle.find(a => a.studentName)?.studentName ||
      classesWithCycle[0]?.parentName ||
      '';

    const parentName = (parentDocName && parentDocName.toLowerCase() !== resolvedStudentName.toLowerCase())
      ? parentDocName
      : 'Parent';

    const classes = classesWithCycle.map(a => ({
      id: a.id,
      tutorName: a.tutorName,
      tutorPhone: a.tutorPhone || '',
      subject: a.subject,
      classLevel: a.classLevel,
      classesPerWeek: a.classesPerWeek,
      studentName: resolvedStudentName || a.studentName || a.parentName || '',
      startDate: a.startDate || '',
      area: a.area || '',
      status: a.status || 'active',
      cycleLabel: a.cycle.label,
    }));

    const studentNames = Array.from(new Set(classes.map(a => a.studentName as string).filter(Boolean)));

    // 3) Fetch attendance per DISTINCT (student, cycle window) pair — several
    //    classes for the same child may share an identical cycle and can
    //    reuse one query; classes with different start dates get their own.
    const cycleKeyFor = (studentName: string, c: { startStr: string; endStr: string }) => `${studentName}::${c.startStr}::${c.endStr}`;
    const uniqueCycleQueries = new Map<string, { studentName: string; startStr: string; endStr: string }>();
    classesWithCycle.forEach(a => {
      const names = Array.from(new Set([a.parentName, resolvedStudentName].filter(Boolean)));
      names.forEach(name => {
        const key = cycleKeyFor(name, a.cycle);
        if (!uniqueCycleQueries.has(key)) uniqueCycleQueries.set(key, { studentName: name, startStr: a.cycle.startStr, endStr: a.cycle.endStr });
      });
    });

    const attResults = await Promise.all(Array.from(uniqueCycleQueries.values()).map(async q => {
      const snap = await db.collection('attendance')
        .where('studentName', '==', q.studentName)
        .where('date', '>=', q.startStr)
        .where('date', '<', q.endStr)
        .get();
      return snap.docs.map(d => ({ id: d.id, ...d.data() } as any));
    }));
    const allAttendanceDocs = new Map<string, any>();
    attResults.flat().forEach(doc => allAttendanceDocs.set(doc.id, doc));

    // Attribute each attendance doc to its matching class (studentName + subject
    // + tutorName + falling inside that class's own cycle window).
    const records: any[] = [];
    const seenRecordIds = new Set<string>();
    const summaryMap: Record<string, { tutorName: string; subject: string; studentName: string; cycleLabel: string; present: number; absent: number; holiday: number; cancelled: number; total: number }> = {};

    classesWithCycle.forEach(a => {
      const aSubNorm = normalizeSubject(a.subject);
      const matches = Array.from(allAttendanceDocs.values()).filter(doc => {
        const studentMatch = doc.studentName === a.parentName || doc.studentName === resolvedStudentName;
        const subjectMatch = normalizeSubject(doc.subject) === aSubNorm;
        const tutorMatch = !doc.tutorName || !a.tutorName || doc.tutorName.toLowerCase().trim() === a.tutorName.toLowerCase().trim();
        const dateMatch = doc.date >= a.cycle.startStr && doc.date < a.cycle.endStr;
        return studentMatch && subjectMatch && tutorMatch && dateMatch;
      });
      matches.forEach(doc => {
        if (!seenRecordIds.has(doc.id)) {
          seenRecordIds.add(doc.id);
          records.push(doc);
        }
      });
      const key = `${a.tutorName}::${a.subject}::${a.parentName}`;
      if (!summaryMap[key]) summaryMap[key] = { tutorName: a.tutorName, subject: a.subject, studentName: a.parentName, cycleLabel: a.cycle.label, present: 0, absent: 0, holiday: 0, cancelled: 0, total: 0 };
      matches.forEach(doc => {
        summaryMap[key][doc.status as 'present' | 'absent' | 'holiday' | 'cancelled']++;
        summaryMap[key].total++;
      });
    });
    records.sort((a, b) => b.date.localeCompare(a.date));

    // Overall label for the top stat cards: if every active class happens to
    // share the same cycle window, show that range; otherwise (mixed start
    // dates), use a neutral label since one date range wouldn't be accurate.
    const distinctLabels = new Set(classesWithCycle.map(a => a.cycle.label));
    const cycleLabel = distinctLabels.size === 1 ? Array.from(distinctLabels)[0] : 'Current Billing Cycle';

    // 4) Fee status for the selected cycle — amount owed and payment status ONLY.
    //    Deliberately never selecting tutorFee or profit here; a parent should
    //    never see what the tutor is paid.
    //
    //    Name matching is normalized (trim + lowercase + collapse spaces) so
    //    casing or trailing-space differences between `parents`, `classes`, and
    //    `fees` (e.g. "Aanji singh" vs "aanji Singh", "Avradeep Sarkar" vs
    //    "Avradeep Sarkar ") still match reliably.
    //    On the current cycle (cycleOffset === 0), we also check all pending
    //    fees for the parent so any unpaid balance (even if billed under the
    //    next/previous calendar month) is never hidden as "Cleared".
    const candidateFeeNames = new Set<string>(
      [
        parentDocStudent,
        parentDocName,
        ...allAssignmentDocs.map((a: any) => a.studentName),
        ...allAssignmentDocs.map((a: any) => a.parentName),
      ]
        .map(n => normalizeName(n || ''))
        .filter(Boolean)
    );

    const cycleMonths = Array.from(
      new Set(
        classesWithCycle.length > 0
          ? classesWithCycle.map(a => monthLabelFromDateStr(a.cycle.startStr, now))
          : [now.toLocaleString('en-IN', { month: 'long', year: 'numeric' })]
      )
    );

    const feeQueries: Promise<FirebaseFirestore.QuerySnapshot>[] = cycleMonths.map(month =>
      db.collection('fees').where('month', '==', month).get()
    );
    if (cycleOffset === 0) {
      feeQueries.push(
        db.collection('fees').where('paymentStatus', '==', 'pending').get()
      );
    }

    const feeSnaps = await Promise.all(feeQueries);
    const matchedFeeDocs = new Map<string, FirebaseFirestore.DocumentData>();
    feeSnaps.forEach(snap => {
      snap.docs.forEach(d => {
        const data = d.data();
        if (candidateFeeNames.has(normalizeName(data.parentName || ''))) {
          matchedFeeDocs.set(d.id, data);
        }
      });
    });

    // Aggregate per-student: if any matched fee is pending, sum only pending
    // amounts as the due balance; otherwise aggregate paid/received entries.
    const rawFees = Array.from(matchedFeeDocs.values()).map(data => ({
      studentName: (data.parentName as string || '').trim(),
      normKey: normalizeName(data.parentName || ''),
      amount: (data.parentFee as number) || 0,
      status: data.paymentStatus as string,
      month: data.month as string,
    }));

    const pendingFeeMonths = Array.from(
      new Set(rawFees.filter(f => f.status === 'pending').map(f => f.month).filter(Boolean))
    );
    const feeMonthLabel =
      pendingFeeMonths.length > 0
        ? pendingFeeMonths.join(', ')
        : cycleMonths.join(', ');

    const feeByStudent = new Map<
      string,
      { studentName: string; pendingAmount: number; paidAmount: number; hasPending: boolean; month: string; status: string }
    >();
    rawFees.forEach(f => {
      const existing = feeByStudent.get(f.normKey);
      const isPending = f.status === 'pending';
      if (existing) {
        if (isPending) {
          existing.hasPending = true;
          existing.pendingAmount += f.amount;
          existing.status = 'pending';
          existing.month = f.month;
        } else {
          existing.paidAmount += f.amount;
        }
      } else {
        feeByStudent.set(f.normKey, {
          studentName: f.studentName,
          pendingAmount: isPending ? f.amount : 0,
          paidAmount: isPending ? 0 : f.amount,
          hasPending: isPending,
          month: f.month,
          status: f.status,
        });
      }
    });
    const fees = Array.from(feeByStudent.values()).map(f => ({
      studentName: f.studentName,
      amount: f.hasPending ? f.pendingAmount : f.paidAmount,
      status: f.hasPending ? 'pending' : f.status,
      month: f.month,
    }));

    return NextResponse.json({
      parentName,
      classes,
      cycleLabel,
      cycleOffset,
      feeMonthLabel,
      records: records.map(r => {
        const remark = (r.remark || r.remarks || r.notes || r.note || '') as string;
        const student = resolvedStudentName || r.studentName || '';
        return {
          id: r.id,
          studentName: student,
          tutorName: r.tutorName,
          subject: r.subject,
          classLevel: r.classLevel,
          date: r.date,
          status: r.status,
          sessionDuration: r.sessionDuration || 1,
          notes: remark,
          remark: remark,
          remarks: remark,
        };
      }),
      summary: Object.values(summaryMap),
      fees,
      minCycleOffset,
    });
  } catch (err) {
    console.error('Parent attendance report error:', err);
    return NextResponse.json({ error: 'Something went wrong' }, { status: 500 });
  }
}