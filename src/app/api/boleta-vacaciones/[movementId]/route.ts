import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { balanceProvisiones } from "@/lib/provisiones";
import { generarPDFBoletaVacaciones } from "@/lib/pdfPreplanilla";
import { NextResponse } from "next/server";

/**
 * Boleta (constancia firmable) de UN movimiento de "vacaciones tomadas"
 * específico — para imprimir y que el colaborador la firme. Ver
 * registrarVacacionesTomadas() en src/app/dashboard/actions.ts (ahí se crea
 * el ProvisionMovement con tipo VACACIONES que esta boleta documenta).
 */
export async function GET(_req: Request, { params }: { params: { movementId: string } }) {
  const session = await getServerSession(authOptions);
  const companyId = (session?.user as any)?.companyId;
  if (!companyId) return NextResponse.json({ error: "No autorizado" }, { status: 401 });

  const movimiento = await prisma.provisionMovement.findUnique({
    where: { id: params.movementId },
    include: { employee: true },
  });

  if (!movimiento || movimiento.companyId !== companyId || movimiento.tipo !== "VACACIONES") {
    return NextResponse.json({ error: "No encontrado" }, { status: 404 });
  }

  const balance = await balanceProvisiones(movimiento.employeeId);

  const bytes = await generarPDFBoletaVacaciones({
    empresa: (await prisma.company.findUnique({ where: { id: companyId } }))?.name ?? "",
    colaborador: movimiento.employee.fullName,
    puesto: movimiento.employee.role,
    cedula: movimiento.employee.cedula,
    fecha: movimiento.fecha,
    dias: Number(movimiento.dias ?? 0),
    note: movimiento.note,
    saldoDiasActual: balance.vacacionesDiasSaldo,
    generadoEl: new Date(),
  });

  const filename = `boleta-vacaciones-${movimiento.employee.fullName.replace(/[^a-z0-9]+/gi, "-")}-${new Date(movimiento.fecha)
    .toISOString()
    .slice(0, 10)}.pdf`;

  return new NextResponse(new Uint8Array(bytes), {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="${filename}"`,
    },
  });
}
