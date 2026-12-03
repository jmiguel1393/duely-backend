# Importación de clientes y préstamos legacy

El importador lee `customer-data.json` y las tres páginas `loans-data*.json` desde la raíz del repositorio. Usa UUID de origen para clientes y préstamos, conserva folios, crea cuotas y registra un pago confirmado de apertura por cada préstamo con `paymentsMade > 0`.

Los pagos de apertura son agregados: se asignan a las cuotas más antiguas según `paymentsMade`. Su fecha se estima con el vencimiento de la última cuota cubierta; los archivos no incluyen fechas ni movimientos individuales. Los teléfonos vacíos se reemplazan por `900000000`. No se crean asignaciones de clientes a usuarios.

Los préstamos cuyo calendario calculado no coincide exactamente con la fecha final exportada, los clientes con varios préstamos y registros inconsistentes aparecen en `skippedLoans` y no se insertan. El importador no inventa fechas para regularizarlos.

En cada ejecución, tanto `--dry-run` como `--apply` generan o actualizan `legacy-import-skipped-<8 primeros caracteres del ID de la compañía>.csv` en la raíz del repositorio. Incluye UUID, folio, cliente, capital, saldo pendiente, estado, pagos realizados y motivos de exclusión. Se escribe antes de validar conflictos con la base, por lo que también queda disponible si la ejecución se detiene por IDs ya existentes.

## Ejecución

Configura `DATABASE_URL` en `.env` apuntando a la base destino y define siempre `LEGACY_IMPORT_COMPANY_ID` con el UUID de la compañía destino (no tiene valor por defecto). Primero aplica la migración del esquema de pagos:

```bash
npm run db:migrate-payment-approval
```

Genera y revisa el reporte sin escribir registros:

```bash
LEGACY_IMPORT_COMPANY_ID=<uuid-de-la-compañía> npm run data:import-legacy -- --dry-run
```

Si el reporte es correcto, define el correo de un administrador activo de la compañía y ejecuta la importación:

```bash
LEGACY_IMPORT_COMPANY_ID=<uuid-de-la-compañía> LEGACY_IMPORT_ADMIN_EMAIL=admin@empresa.com npm run data:import-legacy -- --apply
```

La importación se ejecuta en una transacción. Si falla una inserción, se revierte todo el lote. El script aborta si detecta IDs o códigos ya existentes; no es una operación para repetir sobre datos ya importados.