import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { diasVacacionesPorDias } from "@/lib/payroll";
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
 * Página de SOLO LECTURA — versión en pantalla de los mismos pasos que hace
 * balanceProvisiones() en src/lib/provisiones.ts, para que Jared pueda ver
 * de dónde sale el "Vacaciones acumuladas" de un colaborador sin tener que
 * usar una terminal.
 *
 * IMPORTANTE (cambio hecho tras el caso de Alber, dic-2026): "Vacaciones
 * acumuladas" (en DÍAS) ya NO se calcula sumando lo que cada planilla
 * aprobada registró — se calcula directo desde la fecha de ingreso hasta la
 * fecha de corte (Art. 76-82 CT: 2.5 días por cada mes completo trabajado).
 * Por qué: antes, si a un colaborador se le corrían planillas parciales (de
 * arranque, por ejemplo medio mes corrido como si fuera un mes completo), la
 * suma por planilla terminaba contando más días de los que en realidad
 * habían pasado desde que la persona entró a trabajar. Calcularlo directo
 * desde el ingreso evita ese problema sin importar cuántas planillas
 * parciales se hayan corrido ni con qué periodicidad se hayan etiquetado.
 * La tabla de planillas de abajo se deja solo como referencia de lo que se
 * ha pagado en córdobas/dólares en cada planilla — ya no se usa para sacar
 * el total de días.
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

  const hoy = new Date();
  const diasDesdeIngreso = diasEntre360(new Date(employee.startDate), hoy) + 1;
  const totalAcumulado =
    employee.acumulaPrestaciones && diasDesdeIngreso > 0 ? diasVacacionesPorDias(diasDesdeIngreso) : 0;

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
        <h3 className="font-serif text-base font-semibold mb-3">Antigüedad (así se calculan los días)</h3>
        <p className="text-sm">Fecha de ingreso: <strong>{f(employee.startDate)}</strong></p>
        <p className="text-sm">Fecha de corte (hoy): <strong>{f(hoy)}</strong></p>
        <p className="text-sm">Días transcurridos (convención 30 días por mes): <strong>{diasDesdeIngreso}</strong></p>
        <p className="text-sm mt-2">
          Vacaciones acumuladas = {diasDesdeIngreso} días ÷ 12 ={" "}
          <strong>{totalAcumulado.toFixed(2)} días</strong>
        </p>
      </section>

      <section className="bg-panel border border-line rounded-xl p-5 mb-5">
        <h3 className="font-serif text-base font-semibold mb-1">Total "Vacaciones acumuladas"</h3>
        <p className="text-2xl font-serif font-semibold text-emerald">{totalAcumulado.toFixed(2)} días</p>
      </section>

      <section className="bg-panel border border-line rounded-xl p-5 mb-5">
        <h3 className="font-serif text-base font-semibold mb-3">
          Comprobantes de planillas aprobadas ({payslips.length}) — solo de referencia
        </h3>
        <p className="text-inkfaint text-xs mb-3">
          Esta tabla ya NO se usa para calcular los días acumulados (ver arriba) — se deja solo para ver cuánto se
          provisionó en córdobas/dólares en cada planilla.
        </p>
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
                <th className="pb-2 text-right">Días guardados</th>
              </tr>
            </thead>
            <tbody>
              {payslips.map((ps) => (
                <tr key={ps.id} className="border-b border-line">
                  <td className="py-2 pr-2">{ps.period.label}</td>
                  <td className="py-2 pr-2">{ps.period.tipo}</td>
                  <td className="py-2 pr-2">{ps.periodicidad}</td>
                  <td className="py-2 pr-2">
                    {f(ps.period.periodEnd) === "—" ? `${f(ps.period.createdAt)} (createdAt, sin periodEnd)` : f(ps.period.periodEnd)}
                  </td>
                  <td className="py-2 pr-2 text-right">{Number(ps.provisionVacaciones).toFixed(2)}</td>
                  <td className="py-2 text-right">{Number(ps.diasVacaciones).toFixed(2)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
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
