# Diagrama de Base de Datos - Sistema de Pagos

## Diagrama Entidad Relacion

```mermaid
erDiagram
    payments {
        int        id           PK
        string     order_id
        float      amount
        string     currency
        string     status
        int        attempts
        string     reason
        timestamp  created_at
        timestamp  updated_at
    }

    payment_events {
        int        id           PK
        int        payment_id   FK
        string     event
        string     detail
        timestamp  timestamp
    }

    payments ||--o{ payment_events : "tiene"
```

---

## Tabla: payments

| Columna    | Tipo      | Restricciones        | Descripcion                                       |
|------------|-----------|----------------------|---------------------------------------------------|
| id         | entero    | PK, auto-incremento  | Identificador unico del pago                      |
| order_id   | texto     | NOT NULL             | Identificador de la orden (se aplica trim)        |
| amount     | decimal   | NOT NULL, > 0, <= 1M | Monto del pago                                    |
| currency   | texto     | NOT NULL             | Moneda: USD, EUR, COP, MXN, BRL                   |
| status     | texto     | NOT NULL             | Estado actual del pago (ver maquina de estados)   |
| attempts   | entero    | DEFAULT 0            | Cantidad de intentos de procesamiento             |
| reason     | texto     | NULLABLE             | Motivo del estado o codigo de autorizacion        |
| created_at | timestamp | NOT NULL             | Fecha de creacion del registro                    |
| updated_at | timestamp | NOT NULL             | Fecha de ultima modificacion                      |

---

## Tabla: payment_events

| Columna    | Tipo      | Restricciones      | Descripcion                               |
|------------|-----------|--------------------|-------------------------------------------|
| id         | entero    | PK, auto-incremento| Identificador unico del evento            |
| payment_id | entero    | FK -> payments.id  | Referencia al pago asociado               |
| event      | texto     | NOT NULL           | Tipo de evento (CREATED, PAID, etc.)      |
| detail     | texto     | NULLABLE           | Descripcion adicional del evento          |
| timestamp  | timestamp | NOT NULL           | Fecha y hora exacta del evento            |

---

## Maquina de Estados - payments.status

```mermaid
stateDiagram-v2
    [*] --> PENDING : POST /payments

    PENDING     --> PROCESSING : POST /payments/:id/process
    PENDING     --> CANCELLED  : DELETE /payments/:id

    PROCESSING  --> PAID       : procesador OK
    PROCESSING  --> FAILED     : error del procesador / circuito abierto

    FAILED      --> PENDING    : PATCH /payments/:id/status

    PAID        --> REFUNDED   : PATCH /payments/:id/status

    CANCELLED   --> [*]
    REFUNDED    --> [*]
```

---

## Resumen de Transiciones Validas

| Estado Actual | Estados Permitidos      |
|---------------|-------------------------|
| PENDING       | PROCESSING, CANCELLED   |
| PROCESSING    | PAID, FAILED            |
| PAID          | REFUNDED                |
| FAILED        | PENDING                 |
| CANCELLED     | (ninguno - terminal)    |
| REFUNDED      | (ninguno - terminal)    |

---

## Monedas Permitidas

Valores validos para `payments.currency`:

- USD
- EUR
- COP
- MXN
- BRL

---

## Notas de Negocio

- `amount` acepta valores entre `0.01` y `1,000,000` inclusive.
- `order_id` se almacena con `.trim()` aplicado antes del insert.
- Cada cambio de estado genera automaticamente un registro en `payment_events`.
- El campo `attempts` se incrementa en cada llamada a `POST /payments/:id/process`.
- `reason` puede contener el codigo de autorizacion del procesador (`AUTH_XXXXXXXX`) o el motivo del fallo.
