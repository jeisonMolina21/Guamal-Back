import { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { Reservation } from '../../database/models/Reservation';
import { Property } from '../../database/models/Property';
import { Guest } from '../../database/models/Guest';
import { Inquiry } from '../../database/models/Inquiry';
import { Op } from 'sequelize';
import { parseAssignedPropertyIds, todayInBogota } from '../../utils/dates';
import { requireRole, STAFF_ROLES } from '../../middleware/auth';

export const adminRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get('/dashboard', {
    preHandler: [requireRole(STAFF_ROLES)],
    schema: {
      tags: ['Admin'],
      summary: 'Get dashboard statistics using real database aggregates',
    },
  }, async (request, reply) => {
    try {
      const todayStr = todayInBogota();
      const [year, month] = todayStr.split('-').map(Number);
      const startOfToday = new Date(`${todayStr}T00:00:00-05:00`);
      const monthStartStr = `${year}-${String(month).padStart(2, '0')}-01`;

      // Compute 5-month window start string (YYYY-MM-01)
      const firstTrendDate = new Date(Date.UTC(year, month - 5, 1));
      const windowStartStr = `${firstTrendDate.getUTCFullYear()}-${String(
        firstTrendDate.getUTCMonth() + 1
      ).padStart(2, '0')}-01`;

      const [
        reservationsToday,
        checkinsToday,
        activeTodayReservations,
        confirmedWindowReservations,
        totalProperties,
        totalGuests,
        totalInquiries,
        pendingInquiries,
        recentReservations,
        allProperties,
      ] = await Promise.all([
        Reservation.count({
          where: { createdAt: { [Op.gte]: startOfToday } },
        }),
        Reservation.count({
          where: {
            checkIn: todayStr,
            status: { [Op.in]: ['CONFIRMADA', 'CHECK_IN'] },
          },
        }),
        Reservation.findAll({
          where: {
            status: { [Op.in]: ['CONFIRMADA', 'CHECK_IN'] },
            [Op.and]: [
              { checkIn: { [Op.lte]: todayStr } },
              { checkOut: { [Op.gt]: todayStr } },
            ],
          },
          attributes: ['propertyId', 'assignedPropertyIds'],
        }),
        Reservation.findAll({
          where: {
            status: { [Op.in]: ['CONFIRMADA', 'CHECK_IN', 'COMPLETADA'] },
            checkIn: { [Op.gte]: windowStartStr },
          },
          attributes: ['checkIn', 'totalPrice'],
        }),
        Property.count({ where: { status: 'ACTIVA' } }),
        Guest.count(),
        Inquiry.count(),
        Inquiry.count({ where: { status: 'NUEVO' } }),
        Reservation.findAll({
          where: { status: { [Op.ne]: 'CANCELADA' } },
          include: [
            { model: Guest, attributes: ['id', 'fullName', 'phone', 'email'] },
            { model: Property, attributes: ['id', 'name', 'imageUrl'] },
          ],
          order: [['createdAt', 'DESC']],
          limit: 6,
        }),
        Property.findAll({
          attributes: ['id', 'name', 'status', 'capacity', 'pricePerNight'],
        }),
      ]);

      // Count distinct occupied ACTIVE cabins (supports multi-cabin reservations, capped at totalProperties)
      const activeIds = new Set(
        allProperties.filter((p) => p.status === 'ACTIVA').map((p) => p.id)
      );
      const occupiedSet = new Set<string>();
      for (const r of activeTodayReservations) {
        for (const pid of parseAssignedPropertyIds(r.assignedPropertyIds, r.propertyId)) {
          if (activeIds.has(pid)) occupiedSet.add(pid);
        }
      }
      const occupiedProperties = Math.min(totalProperties, occupiedSet.size);
      const occupancyRate = totalProperties > 0 ? (occupiedProperties / totalProperties) * 100 : 0;

      // Real 5-month revenue trend aggregated strictly from DB records (zero synthetic numbers)
      const monthNames = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];
      const buckets = new Map<string, number>();
      let monthlyRevenue = 0;

      for (const res of confirmedWindowReservations) {
        const key = String(res.checkIn).slice(0, 7); // YYYY-MM
        const amount = Number(res.totalPrice) || 0;
        buckets.set(key, (buckets.get(key) || 0) + amount);
        if (String(res.checkIn) >= monthStartStr && key === `${year}-${String(month).padStart(2, '0')}`) {
          monthlyRevenue += amount;
        }
      }

      const revenueTrend = [];
      for (let i = 4; i >= 0; i--) {
        const d = new Date(Date.UTC(year, month - 1 - i, 1));
        const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
        revenueTrend.push({
          month: monthNames[d.getUTCMonth()],
          revenue: Math.round(buckets.get(key) || 0),
        });
      }

      const isAdmin = request.user.role === 'SUPERADMIN' || request.user.role === 'ADMINISTRADOR';

      return {
        reservationsToday,
        checkinsToday,
        monthlyRevenue: isAdmin ? Math.round(monthlyRevenue) : null,
        restrictedFinancials: !isAdmin,
        occupancyRate: Math.round(occupancyRate),
        totalGuests,
        totalInquiries,
        pendingInquiries,
        totalProperties,
        occupiedProperties,
        recentArrivals: recentReservations,
        properties: allProperties,
        revenueTrend: isAdmin ? revenueTrend : [],
      };
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ error: 'Internal Server Error' });
    }
  });
};
