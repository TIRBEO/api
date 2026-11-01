import { Module } from '@nestjs/common';
import { HealthController } from './health.controller';
import { AuthModule } from './auth/auth.module';
import { UsersModule } from './users/users.module';
import { SecurityModule } from './security/security.module';
import { NotificationsModule } from './notifications/notifications.module';
import { EmailModule } from './email/email.module';
import { MiscModule } from './misc/misc.module';
import { AdminModule } from './admin/admin.module';
import { ApiMountModule } from './api-mount.module';

@Module({
  controllers: [HealthController],
  // ApiMountModule is imported LAST so its catch-all only sees paths the dedicated
  // prefix controllers above did not claim.
  imports: [AuthModule, UsersModule, SecurityModule, NotificationsModule, EmailModule, MiscModule, AdminModule, ApiMountModule],
})
export class AppModule {}
