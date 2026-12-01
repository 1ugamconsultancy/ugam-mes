import { Module } from '@nestjs/common';
import { PlcController } from './plc.controller';
import { PlcService } from './plc.service';
import { PlcEngineService } from './plc-engine.service';

@Module({
  controllers: [PlcController],
  providers: [PlcService, PlcEngineService],
})
export class PlcModule {}
