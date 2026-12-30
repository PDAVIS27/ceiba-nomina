import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { balanceProvisiones, corteCicloAguinaldo, TERMINATION_LABELS } from "@/lib/provisiones";
import { mesesEntre } from "@/lib/dateUtils";
import { formatMonto } from "@/lib/moneda";
import Link from "next/link";
import SubmitButton from "@/components/SubmitButton";
import PagosPendientesFields from "@/components/PagosPendientesFields";
import TipoContratoYPrestaciones from "@/components/TipoContratoYPrestaciones";
import {
  pagarAguinaldo,
  registrarVacacionesTomadas,
  darDeBaja,
  reingresarColaborador,
  actualizarTipoContrato,
  actualizarMoneda,
  actualizarFechaIngreso,
} from "@/app/dashboard/actions";

export const dynamic = "force-dynamic";

const MENSAJES_OK: Record<string, string> = {
  aguinaldo: "Se registró el pago de aguinaldo.",
  vacaciones: "Se registraron los días de vacaciones tomados.",
  baja: "Se dio de baja al colaborador y se calculó su liquidación.",
  reingreso: "Se reingresó al colaborador.",
  config: "Se actualizó el tipo de contrato del colaborador.",
  moneda: "Se actualizó la moneda del colaborador.",
  ingreso: "Se actualizó la fecha de ingreso del colaborador.",
};

export default async function ColaboradorDetallePage({
  params,
  searchParams,
}: {
  params: { id: string };
  searchParams: { ok?: string; error?: string };
}) {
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

  const hoy = new Date();
  const fechaCorte = employee.terminatedAt ? new Date(employee.terminatedAt) : hoy;

  const [balance, payslips, movimientos, liquidacion] = await Promise.all([
    balanceProvisiones(employee.id, fechaCorte),
    prisma.payslip.findMany({
      where: { employeeId: employee.id, period: { status: "APROBADA" } },
      include: { period: true },
      orderBy: { createdAt: "asc" },
    }),
    prisma.provisionMovement.findMany({ where: { employeeId: employee.id }, orderBy: { fecha: "desc" } }),
    prisma.liquidacion.findUnique({
      where: { employeeId: employee.id },
      include: { pagosPendientes: true },
    }),
  ]);

  // El monto que se sugiere en "Registrar pago de aguinaldo" se corta al 30
  // de noviembre del ciclo de aguinaldo (Ley 117), nunca hasta hoy — ver el
  // comentario de corteCicloAguinaldo() en src/lib/provisiones.ts. El resto
  // de esta página (tarjetas de saldo, histórico) sigue usando `balance`
  // (hasta hoy / fecha de baja) sin tocar — ese sí debe reflejar lo
  // realmente acumulado a la fecha, incluyendo días de este diciembre.
  const balanceAguinaldoPago = employee.active
    ? await balanceProvisiones(employee.id, corteCicloAguinaldo(hoy))
    : balance;

  const antiguedadMeses = mesesEntre(new Date(employee.startDate), fechaCorte);

  return (
    <div>
      <Link href="/dashboard/colaboradores" className="text-inkfaint text-xs hover:text-gold transition">← Colaboradores</Link>

      <div className="flex justify-between items-start flex-wrap gap-3 mt-3 mb-8">
        <div>
          <h1 className="font-serif text-3xl font-semibold">{employee.fullName}</h1>
          <div className="text-inkfaint text-sm mt-1">
            {employee.role} {employee.externalCode && `· ${employee.externalCode}`}{" "}
            {employee.cedula && `· Cédula ${employee.cedula}`}{" "}
            {employee.cuentaBancaria && `· Cta. ${employee.cuentaBancaria}`} · {antiguedadMeses} meses de antigüedad
          </div>
        </div>
        {employee.active ? (
          <span className="text-xs font-mono px-3 py-1.5 rounded-full bg-emerald/10 text-emerald border border-emerald">ACTIVO</span>
        ) : (
          <span className="text-xs font-mono px-3 py-1.5 rounded-full bg-lava/10 text-lava border border-lava">
            BAJA — {employee.terminatedAt && new Date(employee.terminatedAt).toLocaleDateString("es-NI")}
          </span>
        )}
      </div>

      {searchParams.ok && MENSAJES_OK[searchParams.ok] && (
        <div className="bg-emerald/10 border border-emerald rounded-lg p-3 mb-6 text-sm">{MENSAJES_OK[searchParams.ok]}</div>
      )}
      {searchParams.error && (
        <div className="bg-lava/10 border border-lava rounded-lg p-3 mb-6 text-sm">{searchParams.error}</div>
      )}

      {employee.active && (
        <section className="bg-panel border border-line rounded-xl p-6 mb-8">
          <h3 className="font-serif text-lg font-semibold mb-1">Tipo de contrato</h3>
          <p className="text-inkdim text-sm mb-4">
            Servicios profesionales no calcula INSS ni la tabla progresiva de IR — retiene un 10% fijo (salvo que el
            negocio esté en Cuota Fija). Es una relación civil/mercantil, no laboral; confirma con un abogado si hay
            duda sobre cuál corresponde a un caso real (el nombre que le des aquí no decide la naturaleza legal de la
            relación si en la práctica hay subordinación). La acumulación de aguinaldo/vacaciones/antigüedad es un
            control aparte, independiente del tipo de contrato: normalmente va apagada para servicios profesionales
            (no es un derecho de esa relación), pero puedes activarla si, en la práctica, el negocio sí se la
            reconoce a este colaborador.
          </p>
          <form action={actualizarTipoContrato} className="flex flex-wrap gap-3 items-end">
            <input type="hidden" name="employeeId" value={employee.id} />
            <TipoContratoYPrestaciones
              defaultTipoContrato={employee.tipoContrato}
              defaultAcumulaPrestaciones={employee.acumulaPrestaciones}
              idPrefix={employee.id}
            />
            <SubmitButton className="px-4 py-2.5 rounded-lg bg-emerald text-[#eafaf3] text-sm font-medium" pendingText="Guardando…">
              Guardar
            </SubmitButton>
          </form>
        </section>
      )}

      {employee.active && (
        <section className="bg-panel border border-line rounded-xl p-6 mb-8">
          <h3 className="font-serif text-lg font-semibold mb-1">Moneda y periodicidad</h3>
          <p className="text-inkdim text-sm mb-4">
            En qué moneda está su salario, y con qué frecuencia se le paga habitualmente. El INSS (7% fijo) y la
            retención de servicios profesionales (10% fijo) se calculan igual en cualquier moneda, pero el IR usa una
            tabla con tramos en córdobas — para un colaborador en <strong>dólares</strong>, Ceiba te va a pedir el
            tipo de cambio del día cada vez que corras su planilla o calcules su liquidación, solo para ubicar el
            tramo correcto. La <strong>periodicidad</strong> queda pre-marcada en su fila cada vez que corras nómina
            a mano — así se puede incluir en la misma corrida junto con colaboradores que cobran distinto (ej. él
            semanal, los demás quincenales), sin tener que separar la planilla. "Semanal" paga una semana completa
            (incluye el descanso semanal pagado, Art. 64 CT) aunque trabaje solo de lunes a viernes; "Semanal — solo
            lunes a viernes" paga ÚNICAMENTE esos 5 días, sin nada por el fin de semana — úsala solo si de verdad
            acordaste con este colaborador pagarle nada más por día trabajado.
          </p>
          <form action={actualizarMoneda} className="flex flex-wrap gap-3 items-end">
            <input type="hidden" name="employeeId" value={employee.id} />
            <div>
              <label className="block text-xs text-inkdim mb-1.5">Moneda</label>
              <select name="moneda" defaultValue={employee.moneda} className="bg-[#12181a] border border-linestrong rounded-lg px-3.5 py-2.5 text-sm">
                <option value="NIO">Córdobas (C$)</option>
                <option value="USD">Dólares (US$)</option>
              </select>
            </div>
            <div>
              <label className="block text-xs text-inkdim mb-1.5">Periodicidad habitual</label>
              <select name="periodicidad" defaultValue={employee.periodicidad} className="bg-[#12181a] border border-linestrong rounded-lg px-3.5 py-2.5 text-sm">
                <option value="MENSUAL">Mensual</option>
                <option value="QUINCENAL">Quincenal</option>
                <option value="SEMANAL">Semanal (7 días, incluye descanso pagado)</option>
                <option value="SEMANAL_5">Semanal — solo lunes a viernes (5 días)</option>
                <option value="SEMANAL_4">Semanal — mes de 4 semanas exactas (÷4)</option>
              </select>
            </div>
            <SubmitButton className="px-4 py-2.5 rounded-lg bg-emerald text-[#eafaf3] text-sm font-medium" pendingText="Guardando…">
              Guardar
            </SubmitButton>
          </form>
        </section>
      )}

      {employee.active && (
        <section className="bg-panel border border-line rounded-xl p-6 mb-8">
          <h3 className="font-serif text-lg font-semibold mb-1">Fecha de ingreso</h3>
          <p className="text-inkdim text-sm mb-4">
            Corrígela si quedó mal al agregarlo (por ejemplo, si se dio de alta en Ceiba días después de su primer
            día real de trabajo). Alimenta la antigüedad (tasa de indemnización por año, Art. 45 CT) y, si todavía no
            tiene ninguna planilla aprobada, el prorrateo de sus provisiones desde el ingreso — corregirla NO
            recalcula planillas ya aprobadas, esas quedan tal como se calcularon en su momento.
          </p>
          <form action={actualizarFechaIngreso} className="flex flex-wrap gap-3 items-end">
            <input type="hidden" name="employeeId" value={employee.id} />
            <div>
              <label className="block text-xs text-inkdim mb-1.5">Fecha de ingreso</label>
              <input
                name="startDate"
                type="date"
                defaultValue={new Date(employee.startDate).toISOString().slice(0, 10)}
                className="bg-[#12181a] border border-linestrong rounded-lg px-3.5 py-2.5 text-sm"
              />
            </div>
            <SubmitButton className="px-4 py-2.5 rounded-lg bg-emerald text-[#eafaf3] text-sm font-medium" pendingText="Guardando…">
              Guardar
            </SubmitButton>
          </form>
        </section>
      )}

      {employee.tipoContrato === "SERVICIOS_PROFESIONALES" && !employee.acumulaPrestaciones && (
        <div className="bg-panel/60 border border-line rounded-xl px-5 py-3 mb-4 text-xs text-inkdim">
          Este colaborador es de <strong>servicios profesionales</strong> y no tiene la acumulación activada — los
          saldos de abajo se mantienen en cero.
        </div>
      )}
      {employee.tipoContrato === "SERVICIOS_PROFESIONALES" && employee.acumulaPrestaciones && (
        <div className="bg-emerald/10 border border-emerald/40 rounded-xl px-5 py-3 mb-4 text-xs text-inkdim">
          Este colaborador es de <strong>servicios profesionales</strong>, pero tiene la acumulación de
          aguinaldo/vacaciones/antigüedad <strong>activada manualmente</strong> — los saldos de abajo sí se van
          llevando, aunque no se le calcule INSS ni la tabla progresiva de IR.
        </div>
      )}
      {employee.tipoContrato !== "SERVICIOS_PROFESIONALES" && !employee.acumulaPrestaciones && (
        <div className="bg-lava/10 border border-lava/40 rounded-xl px-5 py-3 mb-4 text-xs text-inkdim">
          Este colaborador tiene la acumulación de prestaciones <strong>apagada manualmente</strong> — los saldos de
          abajo se mantienen en cero aunque sea un colaborador laboral. Por ley sigue teniendo derecho a aguinaldo,
          vacaciones e indemnización; esto solo apaga el cálculo dentro de Ceiba. Actívalo arriba en "Tipo de
          contrato" si el negocio quiere que la plataforma vuelva a llevar la cuenta.
        </div>
      )}

      <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-8">
        <ProvStat
          label="Aguinaldo"
          saldo={balance.aguinaldoSaldo}
          acumulado={balance.aguinaldoAcumulado}
          movido={balance.aguinaldoPagado}
          movidoLabel="pagado"
          moneda={employee.moneda}
        />
        <ProvStat
          label="Vacaciones"
          saldo={balance.vacacionesSaldo}
          acumulado={balance.vacacionesAcumulado}
          movido={balance.vacacionesTomado}
          movidoLabel="tomado"
          moneda={employee.moneda}
          dias={{
            saldo: balance.vacacionesDiasSaldo,
            acumulado: balance.vacacionesDiasAcumulado,
            movido: balance.vacacionesDiasTomado,
          }}
        />
        <div className="bg-panel border border-line rounded-xl px-5 py-5">
          <div className="text-inkfaint text-[11px] uppercase font-mono tracking-wide">Indemnización acumulada</div>
          <div className="font-serif text-2xl font-semibold mt-2 text-gold">{money(balance.indemnizacionAcumulada, employee.moneda)}</div>
          <div className="text-xs text-inkdim mt-1">Solo se paga si la baja es sin causa u otra causa ajena (Art. 45 CT)</div>
        </div>
      </div>

      {balance.diasProrrateados > 0 && (
        <div className="bg-panel/60 border border-line rounded-xl px-5 py-3 mb-8 text-xs text-inkdim">
          Los montos de arriba incluyen <span className="text-ink font-mono">{balance.diasProrrateados} día{balance.diasProrrateados === 1 ? "" : "s"}</span>{" "}
          prorrateados{"  "}
          ({employee.terminatedAt ? "hasta su fecha de baja" : "hasta hoy"}) que todavía no están cubiertos por ninguna
          planilla aprobada — se calculan con la convención de 30 días por mes, igual que el resto de la nómina.
        </div>
      )}

      <div className="mb-8 -mt-4">
        <Link href={`/dashboard/colaboradores/${employee.id}/diagnostico`} className="text-gold text-xs hover:underline">
          Ver de dónde sale el acumulado de vacaciones (días) →
        </Link>
      </div>

      <section className="bg-panel border border-line rounded-xl p-6 mb-6">
        <h3 className="font-serif text-lg font-semibold mb-4">Histórico de provisiones por período</h3>
        {payslips.length === 0 && (
          <p className="text-inkfaint text-sm">
            Todavía no hay planillas aprobadas para este colaborador — las provisiones se acumulan cada vez que
            apruebas un período en <Link href="/dashboard/historicos" className="text-gold">Históricos</Link>.
          </p>
        )}
        {payslips.length > 0 && (
          <table className="w-full text-sm">
            <thead>
              <tr className="text-inkfaint text-xs uppercase font-mono text-left border-b border-linestrong">
                <th className="pb-2">Período</th>
                <th className="pb-2 text-right">Aguinaldo</th>
                <th className="pb-2 text-right">Vacaciones</th>
                <th className="pb-2 text-right">Días vacaciones</th>
                <th className="pb-2 text-right">Indemnización</th>
              </tr>
            </thead>
            <tbody>
              {payslips.map((ps) => (
                <tr key={ps.id} className="border-b border-line">
                  <td className="py-2.5">{ps.period.label}</td>
                  <td className="py-2.5 text-right font-mono">{money(Number(ps.provisionAguinaldo), ps.moneda)}</td>
                  <td className="py-2.5 text-right font-mono">{money(Number(ps.provisionVacaciones), ps.moneda)}</td>
                  <td className="py-2.5 text-right font-mono text-gold">{Number(ps.diasVacaciones).toFixed(2)}</td>
                  <td className="py-2.5 text-right font-mono">{money(Number(ps.provisionIndemnizacion), ps.moneda)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      {movimientos.length > 0 && (
        <section className="bg-panel border border-line rounded-xl p-6 mb-6">
          <h3 className="font-serif text-lg font-semibold mb-4">Pagos y vacaciones tomadas</h3>
          <table className="w-full text-sm">
            <thead>
              <tr className="text-inkfaint text-xs uppercase font-mono text-left border-b border-linestrong">
                <th className="pb-2">Fecha</th>
                <th className="pb-2">Tipo</th>
                <th className="pb-2 text-right">Monto</th>
                <th className="pb-2">Nota</th>
                <th className="pb-2"></th>
              </tr>
            </thead>
            <tbody>
              {movimientos.map((m) => (
                <tr key={m.id} className="border-b border-line">
                  <td className="py-2.5 text-xs font-mono text-inkfaint">{new Date(m.fecha).toLocaleDateString("es-NI")}</td>
                  <td className="py-2.5">
                    {m.tipo === "AGUINALDO" ? "Aguinaldo pagado" : `Vacaciones tomadas${m.dias ? ` (${Number(m.dias)} días)` : ""}`}
                  </td>
                  <td className="py-2.5 text-right font-mono">{money(Number(m.amount), employee.moneda)}</td>
                  <td className="py-2.5 text-xs text-inkdim">{m.note}</td>
                  <td className="py-2.5 text-right">
                    {m.tipo === "VACACIONES" && (
                      <a href={`/api/boleta-vacaciones/${m.id}`} className="text-gold text-xs hover:underline whitespace-nowrap">
                        Boleta para firmar ↓
                      </a>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}

      {employee.active && (
        <>
          <div className="grid md:grid-cols-2 gap-4 mb-6">
            <section className="bg-panel border border-line rounded-xl p-6">
              <h3 className="font-serif text-lg font-semibold mb-3">Registrar pago de aguinaldo</h3>
              <p className="text-inkdim text-sm mb-4">
                Normalmente se paga en diciembre. Esto reduce el saldo acumulado. El monto sugerido corta al 30 de
                noviembre (ciclo legal de aguinaldo) — no incluye los días que ya van de este diciembre, esos entran
                en el aguinaldo del próximo año.
              </p>
              <form action={pagarAguinaldo} className="flex flex-wrap gap-3 items-end">
                <input type="hidden" name="employeeId" value={employee.id} />
                <div>
                  <label className="block text-xs text-inkdim mb-1.5">Monto pagado (C$)</label>
                  <input name="amount" type="number" min="0" step="0.01" defaultValue={balanceAguinaldoPago.aguinaldoSaldo}
                    className="w-36 bg-[#12181a] border border-linestrong rounded-lg px-3.5 py-2.5 text-sm" />
                </div>
                <div>
                  <label className="block text-xs text-inkdim mb-1.5">Nota (opcional)</label>
                  <input name="note" placeholder="Ej. Aguinaldo dic 2026"
                    className="bg-[#12181a] border border-linestrong rounded-lg px-3.5 py-2.5 text-sm" />
                </div>
                <SubmitButton className="px-4 py-2.5 rounded-lg bg-emerald text-[#eafaf3] text-sm font-medium" pendingText="Guardando…">
                  Registrar pago
                </SubmitButton>
              </form>
            </section>

            <section className="bg-panel border border-line rounded-xl p-6">
              <h3 className="font-serif text-lg font-semibold mb-3">Registrar vacaciones tomadas</h3>
              <p className="text-inkdim text-sm mb-4">
                El monto se calcula con el salario actual (salario ÷ 30 × días). Tiene{" "}
                <strong>{balance.vacacionesDiasSaldo.toFixed(2)} días</strong> de saldo acumulado.
              </p>
              <form action={registrarVacacionesTomadas} className="flex flex-wrap gap-3 items-end">
                <input type="hidden" name="employeeId" value={employee.id} />
                <div>
                  <label className="block text-xs text-inkdim mb-1.5">Días tomados</label>
                  <input name="dias" type="number" min="0" step="0.5" placeholder="6"
                    className="w-28 bg-[#12181a] border border-linestrong rounded-lg px-3.5 py-2.5 text-sm" />
                </div>
                <div>
                  <label className="block text-xs text-inkdim mb-1.5">Nota (opcional)</label>
                  <input name="note" placeholder="Ej. Semana santa"
                    className="bg-[#12181a] border border-linestrong rounded-lg px-3.5 py-2.5 text-sm" />
                </div>
                <SubmitButton className="px-4 py-2.5 rounded-lg bg-emerald text-[#eafaf3] text-sm font-medium" pendingText="Guardando…">
                  Registrar
                </SubmitButton>
              </form>
            </section>
          </div>

          <section className="bg-panel border border-lava/40 rounded-xl p-6">
            <h3 className="font-serif text-lg font-semibold mb-1 text-lava">Dar de baja</h3>
            <p className="text-inkdim text-sm mb-4">
              Esto marca al colaborador como inactivo y calcula su liquidación final (aguinaldo y vacaciones
              pendientes, más indemnización por antigüedad si el tipo de baja corresponde). No es reversible desde
              aquí sin usar "Reingresar" — hazlo con calma.
            </p>
            <form action={darDeBaja} className="flex flex-wrap gap-3 items-end">
              <input type="hidden" name="employeeId" value={employee.id} />
              <div>
                <label className="block text-xs text-inkdim mb-1.5">Fecha de baja</label>
                <input name="terminatedAt" type="date" defaultValue={hoy.toISOString().slice(0, 10)}
                  className="bg-[#12181a] border border-linestrong rounded-lg px-3.5 py-2.5 text-sm" />
              </div>
              <div>
                <label className="block text-xs text-inkdim mb-1.5">Tipo de baja</label>
                <select name="terminationType" required className="bg-[#12181a] border border-linestrong rounded-lg px-3.5 py-2.5 text-sm w-72">
                  {Object.entries(TERMINATION_LABELS).map(([key, v]) => (
                    <option key={key} value={key}>{v.label}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-xs text-inkdim mb-1.5">Nota (opcional)</label>
                <input name="note" placeholder="Detalle del caso"
                  className="bg-[#12181a] border border-linestrong rounded-lg px-3.5 py-2.5 text-sm" />
              </div>

              <div className="w-full border-t border-line pt-3 mt-1">
                <label className="block text-xs text-inkdim mb-1.5">Horas extra pendientes de pagar (opcional)</label>
                <input name="horasExtra" type="number" min="0" step="0.5" placeholder="0"
                  className="w-32 bg-[#12181a] border border-linestrong rounded-lg px-3.5 py-2.5 text-sm" />
                <p className="text-inkfaint text-xs mt-1.5">
                  Se calculan con el salario actual y el recargo del 100% (Art. 62/65 CT) — igual que en la planilla normal.
                </p>
              </div>

              {employee.moneda === "USD" && (
                <div className="w-full border-t border-line pt-3 mt-1">
                  <label className="block text-xs text-inkdim mb-1.5">Tipo de cambio (C$ por US$)</label>
                  <input name="tipoCambio" type="number" min="0" step="0.0001" placeholder="36.6200" required
                    className="w-40 bg-[#12181a] border border-linestrong rounded-lg px-3.5 py-2.5 text-sm" />
                  <p className="text-inkfaint text-xs mt-1.5">
                    Este colaborador se paga en dólares — se necesita el tipo de cambio del día para ubicar bien el
                    tramo de IR (la tabla usa córdobas), tanto de su salario gravable como de horas extra o pagos
                    pendientes.
                  </p>
                </div>
              )}

              <div className="w-full border-t border-line pt-3 mt-1">
                <p className="text-xs text-inkfaint mb-3">
                  Salarios que se le deben y todavía no se le han pagado (una quincena que no se alcanzó a
                  planillar, un mes adicional, una comisión, etc.) — opcional, puedes agregar varios.
                </p>
              </div>
              <PagosPendientesFields />

              <SubmitButton className="px-5 py-3 rounded-lg bg-lava text-white text-sm font-medium" pendingText="Calculando…">
                Dar de baja y calcular liquidación
              </SubmitButton>
            </form>
          </section>
        </>
      )}

      {!employee.active && liquidacion && (
        <section className="bg-panel border border-line rounded-xl p-6">
          <div className="flex justify-between items-center flex-wrap gap-3 mb-4">
            <h3 className="font-serif text-lg font-semibold">Liquidación final</h3>
            <div className="flex gap-2">
              <a
                href={`/api/liquidacion/${employee.id}`}
                className="px-4 py-2 rounded-lg border border-linestrong text-xs text-inkdim hover:border-gold hover:text-gold transition"
              >
                Descargar liquidación (PDF)
              </a>
              <form action={reingresarColaborador}>
                <input type="hidden" name="employeeId" value={employee.id} />
                <SubmitButton className="px-4 py-2 rounded-lg border border-linestrong text-xs text-inkdim hover:border-gold hover:text-gold transition" pendingText="Reingresando…">
                  Reingresar
                </SubmitButton>
              </form>
            </div>
          </div>
          <div className="grid grid-cols-2 md:grid-cols-3 gap-x-8 gap-y-3 text-sm mb-4">
            <Detalle label="Tipo de baja" value={TERMINATION_LABELS[liquidacion.terminationType as keyof typeof TERMINATION_LABELS]?.label ?? liquidacion.terminationType} />
            <Detalle label="Fecha de baja" value={new Date(liquidacion.terminatedAt).toLocaleDateString("es-NI")} />
            <Detalle label="Antigüedad" value={`${liquidacion.antiguedadMeses} meses`} />
            {liquidacion.moneda === "USD" && liquidacion.tipoCambioAplicado && (
              <Detalle label="Tipo de cambio aplicado" value={`C$ ${Number(liquidacion.tipoCambioAplicado).toLocaleString("es-NI", { minimumFractionDigits: 4 })} por US$`} />
            )}
          </div>

          {/* Ingresos: todo lo que se le reconoce, exento y gravable, antes de retenciones. */}
          <div className="border-t border-line pt-4 mb-4">
            <div className="text-xs text-inkfaint uppercase font-mono mb-2">Ingresos</div>
            <div className="grid grid-cols-2 md:grid-cols-3 gap-x-8 gap-y-2 text-sm">
              <Detalle label="Aguinaldo pendiente (exento)" value={money(Number(liquidacion.aguinaldoPendiente), liquidacion.moneda)} />
              <Detalle label="Vacaciones pendientes (gravable)" value={money(Number(liquidacion.vacacionesPendientes), liquidacion.moneda)} />
              {Number(liquidacion.horasExtraCantidad) > 0 && (
                <Detalle
                  label={`Horas extra pendientes · ${Number(liquidacion.horasExtraCantidad)} hrs (gravable)`}
                  value={money(Number(liquidacion.horasExtraMonto), liquidacion.moneda)}
                />
              )}
              <Detalle
                label="Indemnización (exenta)"
                value={liquidacion.aplicaIndemnizacion ? money(Number(liquidacion.indemnizacion), liquidacion.moneda) : "No aplica"}
              />
              {liquidacion.pagosPendientes.map((p) => (
                <Detalle key={p.id} label={`${p.concepto} (gravable)`} value={money(Number(p.monto), liquidacion.moneda)} />
              ))}
            </div>
            <div className="flex justify-between items-center mt-3 pt-3 border-t border-line/60">
              <span className="text-xs text-inkdim">Total ingresos</span>
              <span className="font-mono font-semibold">{money(Number(liquidacion.totalIngresos), liquidacion.moneda)}</span>
            </div>
          </div>

          {/* Deducciones: vacaciones + pagos pendientes se suman en UNA base gravable y la retención se calcula una sola vez sobre esa suma (aguinaldo e indemnización quedan fuera, están exentos). */}
          <div className="border-t border-line pt-4 mb-4">
            <div className="text-xs text-inkfaint uppercase font-mono mb-2">
              Deducciones — {employee.tipoContrato === "SERVICIOS_PROFESIONALES" ? "retención del 10%" : "INSS e IR"} calculados sobre vacaciones + horas extra + pagos pendientes juntos
              ({money(Number(liquidacion.gravableBruto), liquidacion.moneda)} gravable)
            </div>
            <div className="grid grid-cols-2 md:grid-cols-3 gap-x-8 gap-y-2 text-sm">
              {employee.tipoContrato !== "SERVICIOS_PROFESIONALES" && (
                <Detalle label="Seguro Social (INSS 7%)" value={"− " + money(Number(liquidacion.gravableInss), liquidacion.moneda)} />
              )}
              <Detalle
                label={employee.tipoContrato === "SERVICIOS_PROFESIONALES" ? "Retención servicios profesionales (10%)" : "Impuesto sobre la renta (IR)"}
                value={"− " + money(Number(liquidacion.gravableIr), liquidacion.moneda)}
              />
              <Detalle
                label="Total deducciones"
                value={"− " + money(Number(liquidacion.gravableInss) + Number(liquidacion.gravableIr), liquidacion.moneda)}
                bold
              />
            </div>
          </div>

          <div className="pt-4 border-t border-line flex justify-between items-center">
            <span className="text-sm text-inkdim">Neto a recibir</span>
            <span className="font-serif text-2xl font-semibold">{money(Number(liquidacion.total), liquidacion.moneda)}</span>
          </div>
          {liquidacion.note && <p className="text-inkfaint text-xs mt-3">Nota: {liquidacion.note}</p>}
        </section>
      )}
    </div>
  );
}

function ProvStat({
  label,
  saldo,
  acumulado,
  movido,
  movidoLabel,
  moneda,
  dias,
}: {
  label: string;
  saldo: number;
  acumulado: number;
  movido: number;
  movidoLabel: string;
  moneda?: string | null;
  // Para Vacaciones: el mismo saldo/acumulado/movido pero en DÍAS (no en
  // plata) — cuántos días puede tomarse el colaborador, no solo cuánto le
  // corresponde en córdobas. Omite esta prop para los demás (Aguinaldo).
  dias?: { saldo: number; acumulado: number; movido: number };
}) {
  return (
    <div className="bg-panel border border-line rounded-xl px-5 py-5">
      <div className="text-inkfaint text-[11px] uppercase font-mono tracking-wide">{label} — saldo</div>
      <div className="font-serif text-2xl font-semibold mt-2 text-emerald">{money(saldo, moneda)}</div>
      <div className="text-xs text-inkdim mt-1">
        {money(acumulado, moneda)} acumulado · {money(movido, moneda)} {movidoLabel}
      </div>
      {dias && (
        <div className="text-xs text-gold mt-2 pt-2 border-t border-line">
          {dias.saldo.toFixed(2)} día{dias.saldo === 1 ? "" : "s"} de saldo — {dias.acumulado.toFixed(2)} acumulados ·{" "}
          {dias.movido.toFixed(2)} tomados
        </div>
      )}
    </div>
  );
}

function Detalle({ label, value, bold }: { label: string; value: string; bold?: boolean }) {
  return (
    <div>
      <div className="text-inkfaint text-[11px] uppercase font-mono">{label}</div>
      <div className={`font-mono ${bold ? "font-semibold text-ink" : ""}`}>{value}</div>
    </div>
  );
}

function money(n: number, moneda?: string | null) {
  return formatMonto(n, moneda);
}
