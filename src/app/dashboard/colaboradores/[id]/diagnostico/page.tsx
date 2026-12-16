import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { diasVacacionesPorDias, diasDelPeriodoPorPeriodicidad, normalizarPeriodicidad } from "@/lib/payroll";
import { diasEntre360 } from "@/lib/dateUtils";
import Link from "next/link";

export const dynamic = "force-dynamic";

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function f(d: Date | null | undefined): string {
  return d ? new Date(d).toISOString().slice(0, 10) : "—";
}

/**
 * Página de SOLO LECTURA — versión en pantalla de scripts/diagnostico-vacaciones.js,
 * para que Jared pueda ver exactamente de dónde sale el "Vacaciones
 * acumuladas" de un colaborador sin tener que usar una terminal. Reutiliza
 * las mismas funciones que balanceProvisiones() en src/lib/provisiones.ts —
 * si algún día esa lógica cambia, esta pantalla cambia con ella
 * automáticamente (no hay fórmulas duplicadas aquí, solo se muestran los
 * mismos pasos con más detalle).
 */
export default async function DiagnosticoVacacionesPage({ params }: { params: { id: string } }) {
  const session = await getServerSession(authOptions);
  const companyId = (session?.user as any)?.companyId as string;

  const employee = await prisma.employee.findUnique({ where: { id: params.id } });
  if (!employee || employee.companyId !== companyId) {
    return (
      <div>
        <p className="text-inkfaint text-sm">No encontré ese colaborador.</p>
        <Link href="/dashboard/colaboradores" className="text-gold text-sm">← Volver a Colaboradores</Link>
      </div>
    );
  }

  const payslips = await prisma.payslip.findMany({
    where: { employeeId: employee.id, period: { status: "APROBADA" } },
    include: { period: { select: { label: true, periodStart: true, periodEnd: true, createdAt: true, tipo: true } } },
    orderBy: { createdAt: "asc" },
  });

  const movimientos = await prisma.provisionMovement.findMany({
    where: { employeeId: employee.id, tipo: "VACACIONES" },
    orderBy: { createdAt: "asc" },
  });

  // Mismo cálculo, fila por fila, que hace balanceProvisiones() — ver el
  // comentario de vacacionesDiasDePlanillas ahí.
  const filasPlanillas = payslips.map((ps) => {
    const diasGuardados = Number(ps.diasVacaciones);
    const provVac = Number(ps.provisionVacaciones);
    const seReconstruye = diasGuardados === 0 && provVac > 0;
    const diasAporte = seReconstruye
      ? diasVacacionesPorDias(diasDelPeriodoPorPeriodicidad(normalizarPeriodicidad(ps.periodicidad)))
      : diasGuardados;
    return { ps, diasGuardados, provVac, seReconstruye, diasAporte };
  });
  const sumaReconstruida = round2(filasPlanillas.reduce((a, r) => a + r.diasAporte, 0));

  const hoy = new Date();
  const fechasCobertura = payslips.map((p) => p.period.periodEnd ?? p.period.createdAt);
  const ultimaFechaCubierta =
    fechasCobertura.length > 0 ? new Date(Math.max(...fechasCobertura.map((d) => d.getTime()))) : null;
  const desde = ultimaFechaCubierta
    ? new Date(ultimaFechaCubierta.getTime() + 24 * 60 * 60 * 1000)
    : new Date(employee.startDate);

  let diasTramo = 0;
  let diasVacTramo = 0;
  if (employee.acumulaPrestaciones && desde <= hoy) {
    diasTramo = diasEntre360(desde, hoy) + 1;
    diasVacTramo = diasVacacionesPorDias(diasTramo);
  }

  const totalAcumulado = round2(sumaReconstruida + diasVacTramo);
  const totalTomado = round2(movimientos.reduce((a, m) => a + Number(m.dias ?? 0), 0));
  const saldo = round2(totalAcumulado - totalTomado);

  return (
    <div>
      <Link href={`/dashboard/colaboradores/${employee.id}`} className="text-gold text-sm">
        ← Volver a {employee.fullName}
      </Link>
      <h1 className="font-serif text-2xl font-semibold mt-3 mb-1">Diagnóstico de vacaciones</h1>
      <p className="text-inkdim text-sm mb-6">
        Solo lectura — no cambia nada. Muestra paso a paso de dónde sale el "Vacaciones acumuladas" de{" "}
        <strong>{employee.fullName}</strong> (ingreso {f(employee.startDate)}, acumulaPrestaciones:{" "}
        {employee.acumulaPrestaciones ? "sí" : "no"}).
      </p>

      <section className="bg-panel border border-line rounded-xl p-5 mb-5">
        <h3 className="font-serif text-base font-semibold mb-3">
          Comprobantes de planillas aprobadas ({payslips.length})
        </h3>
        {payslips.length === 0 && <p className="text-inkfaint text-sm">Ninguno todavía.</p>}
        {payslips.length > 0 && (
          <table className="w-full text-xs">
            <thead>
              <tr className="text-inkfaint uppercase font-mono text-left border-b border-linestrong">
                <th className="pb-2 pr-2">Período</th>
                <th className="pb-2 pr-2">Tipo</th>
                <th className="pb-2 pr-2">Periodicidad</th>
                <th className="pb-2 pr-2">Fin de período</th>
                <th className="pb-2 pr-2 text-right">Provisión vacac. (C$/US$)</th>
                <th className="pb-2 pr-2 text-right">Días guardados</th>
                <th className="pb-2 text-right">Días que se usan</th>
              </tr>
            </thead>
            <tbody>
              {filasPlanillas.map(({ ps, diasGuardados, provVac, seReconstruye, diasAporte }) => (
                <tr key={ps.id} className="border-b border-line">
                  <td className="py-2 pr-2">{ps.period.label}</td>
                  <td className="py-2 pr-2">{ps.period.tipo}</td>
                  <td className="py-2 pr-2">{ps.periodicidad}</td>
                  <td className="py-2 pr-2">{f(ps.period.periodEnd) === "—" ? `${f(ps.period.createdAt)} (createdAt, sin periodEnd)` : f(ps.period.periodEnd)}</td>
                  <td className="py-2 pr-2 text-right">{provVac.toFixed(2)}</td>
                  <td className="py-2 pr-2 text-right">{diasGuardados.toFixed(2)}</td>
                  <td className="py-2 text-right font-medium" style={seReconstruye ? { color: "#b8860b" } : undefined}>
                    {diasAporte.toFixed(2)} {seReconstruye && "(reconstruido)"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <p className="text-inkfaint text-xs mt-3">
          Suma de esta sección: <strong>{sumaReconstruida.toFixed(2)} días</strong>
        </p>
      </section>

      <section className="bg-panel border border-line rounded-xl p-5 mb-5">
        <h3 className="font-serif text-base font-semibold mb-3">Tramo prorrateado (desde la última cobertura hasta hoy)</h3>
        <p className="text-sm">Última fecha cubierta por una planilla aprobada: <strong>{ultimaFechaCubierta ? f(ultimaFechaCubierta) : "ninguna — usa fecha de ingreso"}</strong></p>
        <p className="text-sm">Desde: <strong>{f(desde)}</strong> &nbsp;·&nbsp; Hasta (hoy): <strong>{f(hoy)}</strong></p>
        <p className="text-sm">Días del tramo (convención 30/360): <strong>{diasTramo}</strong></p>
        <p className="text-sm">Días de vacaciones de ese tramo: <strong>{diasVacTramo.toFixed(2)}</strong></p>
      </section>

      <section className="bg-panel border border-line rounded-xl p-5 mb-5">
        <h3 className="font-serif text-base font-semibold mb-1">Total "Vacaciones acumuladas"</h3>
        <p className="text-2xl font-serif font-semibold text-emerald">
          {sumaReconstruida.toFixed(2)} + {diasVacTramo.toFixed(2)} = {totalAcumulado.toFixed(2)} días
        </p>
      </section>

      <section className="bg-panel border border-line rounded-xl p-5 mb-5">
        <h3 className="font-serif text-base font-semibold mb-3">Movimientos de VACACIONES ya tomadas ({movimientos.length})</h3>
        {movimientos.length === 0 && <p className="text-inkfaint text-sm">Ninguno.</p>}
        {movimientos.length > 0 && (
          <table className="w-full text-xs">
            <thead>
              <tr className="text-inkfaint uppercase font-mono text-left border-b border-linestrong">
                <th className="pb-2 pr-2">Fecha</th>
                <th className="pb-2 pr-2 text-right">Días</th>
                <th className="pb-2 pr-2 text-right">Monto</th>
                <th className="pb-2">Nota</th>
              </tr>
            </thead>
            <tbody>
              {movimientos.map((m) => (
                <tr key={m.id} className="border-b border-line">
                  <td className="py-2 pr-2">{f(m.createdAt)}</td>
                  <td className="py-2 pr-2 text-right">{Number(m.dias ?? 0).toFixed(2)}</td>
                  <td className="py-2 pr-2 text-right">{Number(m.amount).toFixed(2)}</td>
                  <td className="py-2">{m.note ?? ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <p className="text-inkfaint text-xs mt-3">Suma tomado: <strong>{totalTomado.toFixed(2)} días</strong></p>
      </section>

      <section className="bg-panel border border-line rounded-xl p-5">
        <h3 className="font-serif text-base font-semibold mb-1">Saldo final</h3>
        <p className="text-2xl font-serif font-semibold text-gold">
          {totalAcumulado.toFixed(2)} − {totalTomado.toFixed(2)} = {saldo.toFixed(2)} días
        </p>
      </section>
    </div>
  );
}
