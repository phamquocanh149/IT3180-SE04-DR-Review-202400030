import {
  ManifestItemStatus,
  ManifestStatus,
  OrderStatus,
  Role,
  TripStatus,
  User,
  VehicleStatus,
} from '@prisma/client';
import { IdempotencyService } from '../common/idempotency.service';
import { PrismaService } from '../prisma/prisma.service';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import { TripsService } from './trips.service';

const TRIP_ID = 'aaaaaaaa-1111-4111-8111-111111111111';
const ROUTE_ID = '22222222-2222-4222-8222-222222222222';
const VEHICLE_ID = '33333333-3333-4333-8333-333333333333';
const DRIVER_ID = '44444444-4444-4444-8444-444444444444';
const MANIFEST_ID = '55555555-5555-4555-8555-555555555555';
const ORDER_1_ID = '66666666-6666-4666-8666-666666666666';
const ORDER_2_ID = '77777777-7777-4777-8777-777777777777';
const IDEM_KEY = '11111111-2222-4333-8444-555555555555';

const managerUser = { id: '13131313-1313-4131-8131-131313131313', role: Role.MANAGER } as User;

interface FakeTrip {
  id: string;
  code: string;
  routeId: string;
  vehicleId: string;
  driverId: string;
  status: TripStatus;
  plannedDepartureAt: Date;
  plannedArrivalAt: Date | null;
  route: { estimatedDurationMinutes: number };
}

describe('TripsService – kiểm chứng lỗi DR (hủy chuyến & kiểm tra trùng lịch)', () => {
  let service: TripsService;
  let prisma: any;
  let tx: any;
  let idempotency: { execute: jest.Mock; executeWithMeta: jest.Mock };
  let realtime: { emitToTrip: jest.Mock; emitToOrder: jest.Mock; emitToUser: jest.Mock };
  let existingTrips: FakeTrip[];

  beforeEach(() => {
    existingTrips = [];

    tx = {
      route: {
        findFirst: jest.fn().mockResolvedValue({
          id: ROUTE_ID,
          estimatedDurationMinutes: 180,
          isActive: true,
          deletedAt: null,
        }),
      },
      vehicle: {
        findFirst: jest.fn().mockResolvedValue({
          id: VEHICLE_ID,
          status: VehicleStatus.AVAILABLE,
          isActive: true,
          deletedAt: null,
        }),
        findUnique: jest.fn().mockResolvedValue({
          id: VEHICLE_ID,
          status: VehicleStatus.AVAILABLE,
        }),
        update: jest.fn(),
      },
      driver: {
        findFirst: jest.fn().mockResolvedValue({
          id: DRIVER_ID,
          isActive: true,
          deletedAt: null,
        }),
      },
      trip: {
        findUnique: jest.fn(),
        update: jest.fn(),
        create: jest.fn().mockImplementation(async ({ data }: any) => ({
          id: 'new-trip-id',
          ...data,
          version: 1,
        })),
        count: jest.fn().mockImplementation(async ({ where }: any) => {
          return existingTrips.filter((t) => {
            if (where?.id?.not && t.id === where.id.not) return false;
            if (where?.status?.in && !where.status.in.includes(t.status)) return false;
            if (where?.OR) {
              const matchesOr = where.OR.some(
                (cond: any) =>
                  (cond.vehicleId && t.vehicleId === cond.vehicleId) ||
                  (cond.driverId && t.driverId === cond.driverId),
              );
              if (!matchesOr) return false;
            }
            if (where?.AND) {
              for (const cond of where.AND) {
                if (cond.plannedDepartureAt?.lt && !(t.plannedDepartureAt < cond.plannedDepartureAt.lt)) {
                  return false;
                }
                if (cond.OR) {
                  const ok = cond.OR.some((sub: any) => {
                    if ('plannedArrivalAt' in sub && sub.plannedArrivalAt === null) {
                      return t.plannedArrivalAt === null;
                    }
                    if (sub.plannedArrivalAt?.gt) {
                      return t.plannedArrivalAt !== null && t.plannedArrivalAt > sub.plannedArrivalAt.gt;
                    }
                    return false;
                  });
                  if (!ok) return false;
                }
              }
            }
            return true;
          }).length;
        }),
        findMany: jest.fn().mockImplementation(async ({ where }: any) => {
          return existingTrips.filter((t) => {
            if (where?.status?.in && !where.status.in.includes(t.status)) return false;
            if (where?.OR) {
              const matchesOr = where.OR.some(
                (cond: any) =>
                  (cond.vehicleId && t.vehicleId === cond.vehicleId) ||
                  (cond.driverId && t.driverId === cond.driverId),
              );
              if (!matchesOr) return false;
            }
            if (where?.plannedDepartureAt?.lt && !(t.plannedDepartureAt < where.plannedDepartureAt.lt)) {
              return false;
            }
            return true;
          });
        }),
      },
      tripStatusHistory: { create: jest.fn() },
      manifest: {
        findUnique: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      order: {
        update: jest.fn(),
      },
      orderStatusHistory: {
        create: jest.fn(),
      },
    };

    prisma = {
      $transaction: jest.fn(async (work: any) => work(tx)),
    };
    idempotency = {
      execute: jest.fn(async (_u, _o, _k, _p, work) => work(tx)),
      executeWithMeta: jest.fn(async (_u, _o, _k, _p, work) => ({
        data: await work(tx),
        replayed: false,
      })),
    };
    realtime = { emitToTrip: jest.fn(), emitToOrder: jest.fn(), emitToUser: jest.fn() };

    service = new TripsService(
      prisma as unknown as PrismaService,
      idempotency as unknown as IdempotencyService,
      realtime as unknown as RealtimeGateway,
    );
  });

  describe('updateStatus → CANCELLED (DR Bug #1 – L3)', () => {
    it('hoàn trả các đơn WAITING_FOR_DISPATCH trên phiếu kê về RECEIVED, ghi lịch sử và phát order:status_changed (giữ nguyên đơn INCIDENT_HOLD)', async () => {
      tx.trip.findUnique.mockResolvedValue({
        id: TRIP_ID,
        code: 'TRIP-HN-HP-01',
        vehicleId: VEHICLE_ID,
        driverId: DRIVER_ID,
        status: TripStatus.BOARDING,
        version: 2,
      });
      tx.trip.update.mockResolvedValue({
        id: TRIP_ID,
        code: 'TRIP-HN-HP-01',
        vehicleId: VEHICLE_ID,
        driverId: DRIVER_ID,
        status: TripStatus.CANCELLED,
        version: 3,
      });

      const waitingOrder = {
        id: ORDER_1_ID,
        trackingCode: 'HT202612150001',
        status: OrderStatus.WAITING_FOR_DISPATCH,
        version: 4,
      };
      const holdOrder = {
        id: ORDER_2_ID,
        trackingCode: 'HT202612150002',
        status: OrderStatus.INCIDENT_HOLD,
        version: 6,
      };

      tx.manifest.findUnique.mockResolvedValue({
        id: MANIFEST_ID,
        tripId: TRIP_ID,
        status: ManifestStatus.OPEN,
        items: [
          { id: 'item-1', status: ManifestItemStatus.LOADED, package: { id: 'pkg-1', order: waitingOrder } },
          { id: 'item-2', status: ManifestItemStatus.PENDING_LOAD, package: { id: 'pkg-2', order: waitingOrder } },
          { id: 'item-3', status: ManifestItemStatus.DAMAGED, package: { id: 'pkg-3', order: holdOrder } },
        ],
      });
      tx.order.update.mockResolvedValue({
        ...waitingOrder,
        status: OrderStatus.RECEIVED,
        version: 5,
      });

      const res = await service.updateStatus(
        TRIP_ID,
        { status: TripStatus.CANCELLED, note: 'Xe hỏng trước giờ chạy' },
        managerUser,
      );

      expect(res.status).toBe(TripStatus.CANCELLED);
      expect(tx.order.update).toHaveBeenCalledTimes(1);
      expect(tx.order.update).toHaveBeenCalledWith({
        where: { id: ORDER_1_ID },
        data: { status: OrderStatus.RECEIVED, version: { increment: 1 } },
      });
      expect(tx.orderStatusHistory.create).toHaveBeenCalledTimes(1);
      expect(tx.orderStatusHistory.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          orderId: ORDER_1_ID,
          changedById: managerUser.id,
          fromStatus: OrderStatus.WAITING_FOR_DISPATCH,
          toStatus: OrderStatus.RECEIVED,
          reason: expect.stringContaining('TRIP-HN-HP-01'),
        }),
      });
      expect(tx.manifest.updateMany).toHaveBeenCalledWith({
        where: { tripId: TRIP_ID },
        data: { status: ManifestStatus.CLOSED, version: { increment: 1 } },
      });
      expect(realtime.emitToOrder).toHaveBeenCalledWith(
        ORDER_1_ID,
        'order:status_changed',
        expect.objectContaining({
          orderId: ORDER_1_ID,
          trackingCode: 'HT202612150001',
          fromStatus: OrderStatus.WAITING_FOR_DISPATCH,
          toStatus: OrderStatus.RECEIVED,
          actorId: managerUser.id,
          reason: expect.stringContaining('TRIP-HN-HP-01'),
        }),
        5,
      );
    });

    it('hủy chuyến PLANNED chưa có phiếu kê không lỗi và không cập nhật đơn hàng', async () => {
      tx.trip.findUnique.mockResolvedValue({
        id: TRIP_ID,
        code: 'TRIP-EMPTY-01',
        vehicleId: VEHICLE_ID,
        driverId: DRIVER_ID,
        status: TripStatus.PLANNED,
        version: 1,
      });
      tx.trip.update.mockResolvedValue({
        id: TRIP_ID,
        code: 'TRIP-EMPTY-01',
        vehicleId: VEHICLE_ID,
        driverId: DRIVER_ID,
        status: TripStatus.CANCELLED,
        version: 2,
      });
      tx.manifest.findUnique.mockResolvedValue(null);

      const res = await service.updateStatus(TRIP_ID, { status: TripStatus.CANCELLED }, managerUser);

      expect(res.status).toBe(TripStatus.CANCELLED);
      expect(tx.order.update).not.toHaveBeenCalled();
      expect(realtime.emitToOrder).not.toHaveBeenCalled();
    });
  });

  describe('create – kiểm tra trùng lịch khi chuyến cũ plannedArrivalAt = null (DR Bug #3 – L2)', () => {
    beforeEach(() => {
      // Chuyến cũ xuất bến 10/12 08:00 UTC, không nhập plannedArrivalAt (null), tuyến dài 180 phút → dự kiến kết thúc 11:00 UTC
      existingTrips.push({
        id: 'existing-trip-1',
        code: 'TRIP-OLD-01',
        routeId: ROUTE_ID,
        vehicleId: VEHICLE_ID,
        driverId: DRIVER_ID,
        status: TripStatus.PLANNED,
        plannedDepartureAt: new Date('2026-12-10T08:00:00Z'),
        plannedArrivalAt: null,
        route: { estimatedDurationMinutes: 180 },
      });
    });

    it('cho phép lập chuyến mới sau 5 ngày khi chuyến cũ không truyền plannedArrivalAt', async () => {
      const created = await service.create(
        {
          code: 'TRIP-NEW-01',
          routeId: ROUTE_ID,
          vehicleId: VEHICLE_ID,
          driverId: DRIVER_ID,
          plannedDepartureAt: '2026-12-15T08:00:00Z',
        },
        managerUser,
        IDEM_KEY,
      );

      expect(created.code).toBe('TRIP-NEW-01');
      expect(tx.trip.create).toHaveBeenCalledTimes(1);
    });

    it('vẫn chặn 409 TRIP_ASSIGNMENT_CONFLICT khi chuyến mới thực sự trùng khung giờ ước tính của chuyến cũ (08:00–11:00 vs 10:00–13:00)', async () => {
      await expect(
        service.create(
          {
            code: 'TRIP-OVERLAP-01',
            routeId: ROUTE_ID,
            vehicleId: VEHICLE_ID,
            driverId: DRIVER_ID,
            plannedDepartureAt: '2026-12-10T10:00:00Z',
          },
          managerUser,
          IDEM_KEY,
        ),
      ).rejects.toMatchObject({ code: 'TRIP_ASSIGNMENT_CONFLICT' });
    });

    it('cho phép lập chuyến liền kề đúng tại thời điểm kết thúc dự kiến (11:00 = 11:00)', async () => {
      const created = await service.create(
        {
          code: 'TRIP-ADJACENT-01',
          routeId: ROUTE_ID,
          vehicleId: VEHICLE_ID,
          driverId: DRIVER_ID,
          plannedDepartureAt: '2026-12-10T11:00:00Z',
        },
        managerUser,
        IDEM_KEY,
      );

      expect(created.code).toBe('TRIP-ADJACENT-01');
      expect(tx.trip.create).toHaveBeenCalledTimes(1);
    });
  });
});
