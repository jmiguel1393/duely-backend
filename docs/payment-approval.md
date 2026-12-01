# Validacion de pagos

## Despliegue

Antes de desplegar el nuevo flujo, ejecutar la migracion sobre la base de datos configurada en `DATABASE_URL`:

```bash
npm run db:migrate-payment-approval
```

La migracion es transaccional y puede ejecutarse mas de una vez. Conserva los pagos existentes. No asigna aprobador ni fecha de aprobacion a los pagos historicos confirmados.

## Registro

`POST /api/loans/:loanId/installments/:installmentId/payments` requiere sesion autenticada:

```json
{
  "paymentId": "c342968b-d884-40ac-a556-5d906d001a08",
  "amount": 30,
  "paymentMethod": "YAPE",
  "reference": "OP-123"
}
```

El pago se registra como `PENDING` y no modifica saldos ni estados. `principalAmount` e `interestAmount` de la respuesta son provisionales mientras `allocationStatus` sea `PROVISIONAL`. La fecha del pago se registra al enviar la solicitud; la aprobacion tiene una fecha separada.

Cada pago nuevo necesita un `paymentId` unico. Un reintento con el mismo identificador, usuario y datos devuelve el pago existente. Un identificador reutilizado con datos distintos devuelve `409`.

## Revision

Solo usuarios `ADMIN` de la misma compania pueden consultar, aprobar o rechazar pagos. Un administrador puede aprobar sus propios registros.

- `GET /api/loans/payments/pending?page=1&limit=20`: cola paginada de pagos pendientes.
- `POST /api/loans/payments/:paymentId/approve`: confirma el pago y devuelve `allocationStatus: FINAL`, el usuario y fecha de aprobacion.
- `POST /api/loans/payments/:paymentId/reject`: rechaza el pago con cuerpo `{"reason": "Motivo"}` y registra usuario, fecha y motivo. El estado pasa a `VOIDED`.

La aprobacion recalcula el saldo bajo bloqueo y aplica primero el interes pendiente, luego el capital. Los pagos pendientes no reservan saldo: si otro pago se aprueba antes y el importe ya no cabe, la aprobacion devuelve `409` y el pago permanece pendiente para revision. La aprobacion y el rechazo admiten reintentos; solo el primer resultado afecta el estado.

El historial, el dashboard y el listado de prestamos consideran unicamente pagos `CONFIRMED`. Un rechazo no reduce la deuda. Un pago confirmado no puede rechazarse mediante este endpoint.