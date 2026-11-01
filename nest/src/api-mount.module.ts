import { Module } from '@nestjs/common';
import { ApiMountController } from './api-mount.controller';

@Module({
  controllers: [ApiMountController],
})
export class ApiMountModule {}
