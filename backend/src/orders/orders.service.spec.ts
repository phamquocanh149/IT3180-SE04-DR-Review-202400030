import { NotificationType, OrderStatus, Role, ServiceLevel, User } from '@prisma/client';
import { IdempotencyService } from '../common/idempotency.service';
import { PricingService } from '../pricing/pricing.service';
import { PrismaService } from '../prisma/prisma.service';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import { OrdersService } from './orders.service';

const ORDER_ID = '99999999-9999-4999-8999-999999999999';
const ORIGIN_ID = '22222222-2222-4222-8222-222222222222';
const DEST_ID = '44444444-4444-4444-8444-444444444444';
const ROUTE_ID = '55555555-5555-4555-8555-555555555555';
const RULE_ID = '66666666-6666-4666-8666-666666666666';
const IDEM_KEY_RECEIVE = '11111111-2222-4333-8444-555555555551';
const IDEM_KEY_CANCEL = '11111111-2222-4333-8444-555555555552';

const customerUser = { id: '11111111-1111-4111-8111-111111111111', role: Role.CUSTOMER } as User;
const staffUser = { id: '12121212-1212-4121-8121-121212121212', role: Role.STAFF } as User;
const managerUser = { id: '13131313-1313-4131-8131-131313131313', role: Role.MANAGER } as User;

function makeOrder(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: ORDER_ID,
    trackingCode: 'HT202612150099',
    customerId: customerUser.id,
    senderName: 'Nguyen Van A',
    senderPhone: '0900000001',
    senderAddress: null,
    recipientName: 'Tran Thi B',
    recipientPhone: '0900000002',
    recipientAddress: null,
    originStationId: ORIGIN_ID,
    destinationStationId: DEST_ID,
    routeId: ROUTE_ID,
    priceRuleId: RULE_ID,
    description: 'Ho so khan',
    packageCount: 1,
    weightGrams: 1000,
    serviceLevel: ServiceLevel.EXPRESS,
    codAmountVnd: 0,
    shippingFeeVnd: 50000,
    status: OrderStatus.PENDING_RECEIPT,
    version: 1,
    note: null,
    createdAt: new Date('2026-12-15T08:00:00Z'),
    updatedAt: new Date('2026-12-15T08:00:00Z'),
    ...overrides,
  };
}

describe('OrdersService – chống phát sự kiện realtime trùng khi Idempotency replay (DR Bug #2 – L3)', () => {
  let service: OrdersService;
  let prisma: any;
  let tx: any;
  let idempotency: IdempotencyService;
  let pricing: { findEffectiveRule: jest.Mock; calculate: jest.Mock };
  let realtime: { emitToOrder: jest.Mock; emitToUser: jest.Mock };
  let idempotencyStore: Map<string, any>;

  beforeEach(() => {
    idempotencyStore = new Map();

    tx = {
      idempotencyRecord: {
        findUnique: jest.fn(async ({ where }: any) => {
          const k = where.actorId_operation_key;
          return idempotencyStore.get(`${k.actorId}|${k.operation}|${k.key}`) ?? null;
        }),
        create: jest.fn(async ({ data }: any) => {
          const rec = { id: `rec-${idempotencyStore.size + 1}`, ...data };
          idempotencyStore.set(`${data.actorId}|${data.operation}|${data.key}`, rec);
          return rec;
        }),
        delete: jest.fn(async () => undefined),
      },
      order: { findUnique: jest.fn(), update: jest.fn() },
      package: { findMany: jest.fn(), update: jest.fn() },
      orderStatusHistory: { create: jest.fn() },
      notification: { create: jest.fn() },
    };

    prisma = {
      $transaction: jest.fn(async (work: any) => work(tx)),
      idempotencyRecord: tx.idempotencyRecord,
    };

    // Dùng IdempotencyService thật với store giả lập trong bộ nhớ để tái hiện đúng replay
    idempotency = new IdempotencyService(prisma as unknown as PrismaService);
    pricing = {
      findEffectiveRule: jest.fn().mockResolvedValue({ id: RULE_ID }),
      calculate: jest.fn().mockReturnValue({ totalVnd: 65000 }),
    };
    realtime = { emitToOrder: jest.fn(), emitToUser: jest.fn() };

    service = new OrdersService(
      prisma as unknown as PrismaService,
      idempotency,
      pricing as unknown as PricingService,
      realtime as unknown as RealtimeGateway,
    );
  });

  it('receive: gửi lại cùng Idempotency-Key không được phát trùng order:status_changed và notification:new', async () => {
    const order = makeOrder();
    tx.order.findUnique.mockResolvedValue(order);
    tx.package.findMany.mockResolvedValue([{ id: 'pkg-1', packageCode: 'PK-1' }]);
    tx.order.update.mockResolvedValue({
      ...order,
      status: OrderStatus.RECEIVED,
      weightGrams: 1500,
      shippingFeeVnd: 65000,
      version: 2,
    });
    tx.notification.create.mockResolvedValue({
      id: 'notif-receive-1',
      userId: customerUser.id,
      type: NotificationType.ORDER_STATUS,
      title: 'Bến gửi đã tiếp nhận hàng',
      body: 'Đơn đã tiếp nhận',
      createdAt: new Date('2026-12-15T08:05:00Z'),
    });

    const dto = { actualWeightGrams: 1500, receivedAtStationId: ORIGIN_ID, note: 'Cân lại' };
    const first = await service.receive(ORDER_ID, dto, staffUser, IDEM_KEY_RECEIVE);
    const second = await service.receive(ORDER_ID, dto, staffUser, IDEM_KEY_RECEIVE);

    expect(first.status).toBe(OrderStatus.RECEIVED);
    expect(second).toEqual(JSON.parse(JSON.stringify(first)));
    expect(tx.order.update).toHaveBeenCalledTimes(1);
    expect(realtime.emitToOrder).toHaveBeenCalledTimes(1);
    expect(realtime.emitToUser).toHaveBeenCalledTimes(1);
  });

  it('cancel: gửi lại cùng Idempotency-Key không được phát trùng order:status_changed và notification:new', async () => {
    const order = makeOrder({ status: OrderStatus.RECEIVED, version: 2 });
    tx.order.findUnique.mockResolvedValue(order);
    tx.order.update.mockResolvedValue({
      ...order,
      status: OrderStatus.CANCELLED,
      version: 3,
    });
    tx.notification.create.mockResolvedValue({
      id: 'notif-cancel-1',
      userId: customerUser.id,
      type: NotificationType.ORDER_STATUS,
      title: 'Đơn hàng đã bị hủy',
      body: 'Đơn bị hủy',
      createdAt: new Date('2026-12-15T08:10:00Z'),
    });

    const dto = { reason: 'Khách yêu cầu hủy trước khi lên chuyến' };
    const first = await service.cancel(ORDER_ID, dto, managerUser, IDEM_KEY_CANCEL);
    const second = await service.cancel(ORDER_ID, dto, managerUser, IDEM_KEY_CANCEL);

    expect(first.status).toBe(OrderStatus.CANCELLED);
    expect(second).toEqual(JSON.parse(JSON.stringify(first)));
    expect(tx.order.update).toHaveBeenCalledTimes(1);
    expect(realtime.emitToOrder).toHaveBeenCalledTimes(1);
    expect(realtime.emitToUser).toHaveBeenCalledTimes(1);
  });
});
